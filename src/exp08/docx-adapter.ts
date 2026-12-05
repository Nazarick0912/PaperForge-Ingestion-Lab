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
  type OoxmlRelationship,
  type OoxmlSecurityLimits,
} from "./ooxml-security.js";

export interface DocxParagraphItem {
  kind: "paragraph";
  structuralId: string;
  bodyOrderIndex: number;
  bodyParagraphIndex: number;
  section: "body";
  role: "title" | "heading" | "list-item" | "caption" | "paragraph";
  headingLevel?: number;
  listInfo?: {
    listId: string;
    level: number;
    format: string;
    marker: string;
  };
  text: string;
}

export interface DocxTableCell {
  structuralId: string;
  displayText: string;
  status: "present" | "blank";
  rowSpan: number;
  colSpan: number;
}

export interface DocxTableItem {
  kind: "table";
  structuralId: string;
  bodyOrderIndex: number;
  tableIndex: number;
  headers: string[];
  headerRowCells: DocxTableCell[];
  rows: DocxTableCell[][];
  hasMergedCells: boolean;
}

export interface DocxMathItem {
  kind: "math";
  structuralId: string;
  bodyOrderIndex: number;
  bodyParagraphIndex: number;
  displayText: string;
  latexApprox: string;
  isApproximated: boolean;
  notes: string;
}

export interface DocxImageItem {
  kind: "image";
  structuralId: string;
  bodyOrderIndex: number;
  bodyParagraphIndex: number;
  relationshipId: string;
  mediaPartPath: string;
  placement: "inline" | "floating-anchor";
  emuWidth: number | null;
  emuHeight: number | null;
  altText: string | null;
  associatedCaption: string | null;
  imageSha256: string;
  encodedBytes: number;
  inspected: InspectedImageMetadata;
  savedRelativePath: string | null;
}

export interface DocxUnsupportedItem {
  kind: "unsupported";
  structuralId: string;
  bodyOrderIndex: number;
  bodyParagraphIndex: number;
  featureKind:
    | "floating-textbox"
    | "ole-object"
    | "smartart"
    | "external-media-link"
    | "unsupported-media-format"
    | "missing-media-part"
    | "oversized-image";
  summary: string;
  recoveredAuxiliaryText?: string;
  relationshipId?: string;
  mediaPartPath?: string;
}

export type DocxBodyItem =
  | DocxParagraphItem
  | DocxTableItem
  | DocxMathItem
  | DocxImageItem
  | DocxUnsupportedItem;

export interface DocxAuxiliaryTextItem {
  structuralId: string;
  section: "header" | "footer" | "comment" | "footnote" | "endnote" | "floating-textbox";
  partPath: string;
  author?: string;
  text: string;
}

export interface DocxNativeExtractionResult {
  filename: string;
  filePath: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  processingDurationMs: number;
  zipEntryCount: number;
  totalDecompressedBytes: number;
  paragraphNumberingConvention: string;
  bodyItems: DocxBodyItem[];
  auxiliaryItems: DocxAuxiliaryTextItem[];
  warnings: string[];
  limitations: string[];
}

const CAPTION_REGEX = /^\s*(fig(ure)?|table|tbl|diagram|chart|graph|exhibit)\s*[\dA-Za-z.:-]/i;

function extractRunTextFromParagraph(pEl: XmlElement, skipDrawingSubtrees = true): string {
  const parts: string[] = [];
  const walk = (el: XmlElement) => {
    const ln = el.localName || el.nodeName.split(":").pop();
    if (skipDrawingSubtrees && (ln === "drawing" || ln === "pict" || ln === "object" || ln === "oMath" || ln === "oMathPara")) {
      return;
    }
    if (ln === "t") {
      parts.push(el.textContent ?? "");
      return;
    }
    if (ln === "tab") {
      parts.push("\t");
      return;
    }
    if (ln === "br" || ln === "cr") {
      parts.push("\n");
      return;
    }
    for (const child of getDirectChildElements(el)) {
      walk(child);
    }
  };
  walk(pEl);
  return parts.join("").replace(/[ \t]+/g, " ").trim();
}

/**
 * Converts native OOXML Math (OMML `<m:oMath>`) into readable display text + approximate LaTeX.
 * Explicitly marks output as approximated when complex OMML elements exist.
 */
function serializeOmmlNode(el: XmlElement): { display: string; latex: string; complex: boolean } {
  const ln = el.localName || el.nodeName.split(":").pop();
  if (ln === "t") {
    const t = el.textContent ?? "";
    return { display: t, latex: t, complex: false };
  }
  if (ln === "f") {
    const numEl = getDirectChildElements(el, "num")[0];
    const denEl = getDirectChildElements(el, "den")[0];
    const num = numEl ? serializeOmmlNode(numEl) : { display: "", latex: "", complex: false };
    const den = denEl ? serializeOmmlNode(denEl) : { display: "", latex: "", complex: false };
    return {
      display: `(${num.display.trim()}) / (${den.display.trim()})`,
      latex: `\\frac{${num.latex.trim()}}{${den.latex.trim()}}`,
      complex: num.complex || den.complex,
    };
  }
  if (ln === "rad") {
    const degEl = getDirectChildElements(el, "deg")[0];
    const eEl = getDirectChildElements(el, "e")[0];
    const deg = degEl ? serializeOmmlNode(degEl) : { display: "", latex: "", complex: false };
    const base = eEl ? serializeOmmlNode(eEl) : { display: "", latex: "", complex: false };
    const degTrim = deg.display.trim();
    return {
      display: degTrim ? `root[${degTrim}](${base.display.trim()})` : `√(${base.display.trim()})`,
      latex: degTrim ? `\\sqrt[${deg.latex.trim()}]{${base.latex.trim()}}` : `\\sqrt{${base.latex.trim()}}`,
      complex: deg.complex || base.complex,
    };
  }
  if (ln === "sSup") {
    const eEl = getDirectChildElements(el, "e")[0];
    const supEl = getDirectChildElements(el, "sup")[0];
    const e = eEl ? serializeOmmlNode(eEl) : { display: "", latex: "", complex: false };
    const s = supEl ? serializeOmmlNode(supEl) : { display: "", latex: "", complex: false };
    return {
      display: `${e.display}^${s.display}`,
      latex: `${e.latex}^{${s.latex}}`,
      complex: e.complex || s.complex,
    };
  }
  if (ln === "sSub") {
    const eEl = getDirectChildElements(el, "e")[0];
    const subEl = getDirectChildElements(el, "sub")[0];
    const e = eEl ? serializeOmmlNode(eEl) : { display: "", latex: "", complex: false };
    const s = subEl ? serializeOmmlNode(subEl) : { display: "", latex: "", complex: false };
    return {
      display: `${e.display}_${s.display}`,
      latex: `${e.latex}_{${s.latex}}`,
      complex: e.complex || s.complex,
    };
  }
  if (ln === "m" || ln === "nary" || ln === "eqArr") {
    // Matrix, n-ary operator (integral/sum), or equation array: recurse but flag approximated
    const children = getDirectChildElements(el).map((c) => serializeOmmlNode(c));
    return {
      display: children.map((c) => c.display).join(" ").replace(/\s+/g, " ").trim(),
      latex: children.map((c) => c.latex).join(" ").replace(/\s+/g, " ").trim(),
      complex: true,
    };
  }
  if (ln === "rPr" || ln === "fPr" || ln === "radPr" || ln === "oMathParaPr" || ln === "ctrlPr") {
    return { display: "", latex: "", complex: false };
  }
  const children = getDirectChildElements(el).map((c) => serializeOmmlNode(c));
  return {
    display: children.map((c) => c.display).join(""),
    latex: children.map((c) => c.latex).join(""),
    complex: children.some((c) => c.complex),
  };
}

interface StyleMeta {
  name: string;
  outlineLevel?: number;
}

function parseStylesMap(pkg: BoundedOoxmlPackage): Map<string, StyleMeta> {
  const map = new Map<string, StyleMeta>();
  const buf = pkg.entries.get("word/styles.xml");
  if (!buf) return map;
  const doc = parseSafeXml(buf, "word/styles.xml");
  for (const st of getElementsByLocalName(doc.documentElement, "style")) {
    const styleId = getAttrByLocalName(st, "styleId");
    if (!styleId) continue;
    const nameEl = getDirectChildElements(st, "name")[0];
    const name = getAttrByLocalName(nameEl ?? null, "val") ?? styleId;
    const pPr = getDirectChildElements(st, "pPr")[0];
    const outLvlEl = getDirectChildElements(pPr ?? null, "outlineLvl")[0];
    const rawLvl = getAttrByLocalName(outLvlEl ?? null, "val");
    const outlineLevel = rawLvl !== null ? Number(rawLvl) : undefined;
    map.set(styleId, { name, outlineLevel: Number.isInteger(outlineLevel) ? outlineLevel : undefined });
  }
  return map;
}

function parseNumberingFormats(pkg: BoundedOoxmlPackage): Map<string, { numFmt: string; lvlText: string }> {
  // Key: `${numId}:${ilvl}`
  const result = new Map<string, { numFmt: string; lvlText: string }>();
  const buf = pkg.entries.get("word/numbering.xml");
  if (!buf) return result;
  const doc = parseSafeXml(buf, "word/numbering.xml");

  const abstractMap = new Map<string, Map<string, { numFmt: string; lvlText: string }>>();
  for (const ab of getElementsByLocalName(doc.documentElement, "abstractNum")) {
    const abId = getAttrByLocalName(ab, "abstractNumId");
    if (!abId) continue;
    const lvls = new Map<string, { numFmt: string; lvlText: string }>();
    for (const lvl of getDirectChildElements(ab, "lvl")) {
      const ilvl = getAttrByLocalName(lvl, "ilvl") ?? "0";
      const fmtEl = getDirectChildElements(lvl, "numFmt")[0];
      const txtEl = getDirectChildElements(lvl, "lvlText")[0];
      lvls.set(ilvl, {
        numFmt: getAttrByLocalName(fmtEl ?? null, "val") ?? "decimal",
        lvlText: getAttrByLocalName(txtEl ?? null, "val") ?? "•",
      });
    }
    abstractMap.set(abId, lvls);
  }

  for (const num of getElementsByLocalName(doc.documentElement, "num")) {
    const numId = getAttrByLocalName(num, "numId");
    const abRef = getDirectChildElements(num, "abstractNumId")[0];
    const abId = getAttrByLocalName(abRef ?? null, "val");
    if (!numId || !abId) continue;
    const lvls = abstractMap.get(abId);
    if (!lvls) continue;
    for (const [ilvl, info] of lvls.entries()) {
      result.set(`${numId}:${ilvl}`, info);
    }
  }
  return result;
}

function parseDocxTable(tblEl: XmlElement, tableIndex: number, bodyOrderIndex: number): DocxTableItem {
  const trEls = getDirectChildElements(tblEl, "tr");
  interface RawCell {
    gridCol: number;
    colSpan: number;
    vMerge: "none" | "restart" | "continue";
    text: string;
    structuralId: string;
  }

  const rawRows: RawCell[][] = [];
  let hasMergedCells = false;

  for (let r = 0; r < trEls.length; r++) {
    const tr = trEls[r]!;
    const tcEls = getDirectChildElements(tr, "tc");
    const rowCells: RawCell[] = [];
    let gridCol = 0;
    for (let c = 0; c < tcEls.length; c++) {
      const tc = tcEls[c]!;
      const tcPr = getDirectChildElements(tc, "tcPr")[0];
      const gridSpanEl = getDirectChildElements(tcPr ?? null, "gridSpan")[0];
      const colSpan = Math.max(1, Number(getAttrByLocalName(gridSpanEl ?? null, "val") ?? "1") || 1);
      const vMergeEl = getDirectChildElements(tcPr ?? null, "vMerge")[0];
      let vMerge: "none" | "restart" | "continue" = "none";
      if (vMergeEl) {
        const val = getAttrByLocalName(vMergeEl, "val");
        vMerge = val === "restart" ? "restart" : "continue";
      }
      if (colSpan > 1 || vMerge !== "none") hasMergedCells = true;

      const cellParagraphs = getDirectChildElements(tc, "p")
        .map((p) => extractRunTextFromParagraph(p, true))
        .filter((t) => t.length > 0);
      const text = cellParagraphs.join("\n").trim();

      rowCells.push({
        gridCol,
        colSpan,
        vMerge,
        text,
        structuralId: `docx:body/tbl[${tableIndex}]/r[${r + 1}]/c[${c + 1}]`,
      });
      gridCol += colSpan;
    }
    rawRows.push(rowCells);
  }

  // Compute exact rowSpan for vMerge="restart" cells by counting downward continuations at the same gridCol
  const resolvedRows: DocxTableCell[][] = rawRows.map((row) =>
    row.map((cell) => ({
      structuralId: cell.structuralId,
      displayText: cell.text,
      status: cell.text.length > 0 ? "present" : "blank",
      rowSpan: 1,
      colSpan: cell.colSpan,
    }))
  );

  for (let r = 0; r < rawRows.length; r++) {
    for (let c = 0; c < rawRows[r]!.length; c++) {
      const cell = rawRows[r]![c]!;
      if (cell.vMerge === "restart") {
        let span = 1;
        for (let r2 = r + 1; r2 < rawRows.length; r2++) {
          const cont = rawRows[r2]!.find((x) => x.gridCol === cell.gridCol);
          if (cont && cont.vMerge === "continue") {
            span += 1;
          } else {
            break;
          }
        }
        resolvedRows[r]![c]!.rowSpan = span;
      }
    }
  }

  // Exclude pure vMerge="continue" placeholder cells from final row cell lists while preserving accurate rowSpan on origin
  const cleanRows: DocxTableCell[][] = [];
  for (let r = 0; r < rawRows.length; r++) {
    const outRow: DocxTableCell[] = [];
    for (let c = 0; c < rawRows[r]!.length; c++) {
      if (rawRows[r]![c]!.vMerge === "continue" && rawRows[r]![c]!.text.length === 0) {
        continue;
      }
      outRow.push(resolvedRows[r]![c]!);
    }
    cleanRows.push(outRow);
  }

  const headerRowCells = cleanRows[0] ?? [];
  const headers = headerRowCells.map((c) => c.displayText);
  const dataRows = cleanRows.slice(1);

  return {
    kind: "table",
    structuralId: `docx:body/tbl[${tableIndex}]`,
    bodyOrderIndex,
    tableIndex,
    headers,
    headerRowCells,
    rows: dataRows,
    hasMergedCells,
  };
}

export function extractDocxNative(
  filePath: string,
  options: {
    assetOutputDir?: string;
    existingPackage?: BoundedOoxmlPackage;
    limits?: Partial<OoxmlSecurityLimits>;
    abortSignal?: AbortSignal;
  } = {}
): DocxNativeExtractionResult {
  const start = performance.now();
  const pkg =
    options.existingPackage ??
    openBoundedOoxmlPackage(filePath, options.limits, options.abortSignal);

  const warnings: string[] = [...pkg.warnings];
  const limitations: string[] = [
    "DOCX is a flow-based format without fixed physical page numbers; source locations use deterministic structural-element IDs rather than fabricated page numbers.",
  ];

  const docBuf = pkg.entries.get("word/document.xml");
  if (!docBuf) {
    throw new OoxmlSecurityError(
      "MISSING_REQUIRED_PART",
      'DOCX package is missing required "word/document.xml" part.'
    );
  }

  const docXml = parseSafeXml(docBuf, "word/document.xml", options.limits?.maxXmlBytes);
  const bodyEl = getElementsByLocalName(docXml.documentElement, "body")[0];
  if (!bodyEl) {
    throw new OoxmlSecurityError("XML_MALFORMED", 'word/document.xml is missing "<w:body>".');
  }

  // Parse relationships (recording and blocking any TargetMode="External")
  parseOoxmlRelationships(pkg, "", "_rels/.rels", warnings);
  const docRels = parseOoxmlRelationships(
    pkg,
    "word/document.xml",
    "word/_rels/document.xml.rels",
    warnings
  );

  const stylesMap = parseStylesMap(pkg);
  const numFormats = parseNumberingFormats(pkg);

  if (options.assetOutputDir) {
    fs.mkdirSync(options.assetOutputDir, { recursive: true });
  }

  const bodyItems: DocxBodyItem[] = [];
  const auxiliaryItems: DocxAuxiliaryTextItem[] = [];
  const listCounters = new Map<string, number>();

  let bodyOrderIndex = 0;
  let bodyParagraphIndex = 0;
  let tableIndex = 0;
  let savedAssetSeq = 0;

  const topChildren = getDirectChildElements(bodyEl);

  for (const child of topChildren) {
    if (options.abortSignal?.aborted) {
      throw new OoxmlSecurityError("CANCELLED", "DOCX extraction cancelled via AbortSignal.");
    }
    const ln = child.localName || child.nodeName.split(":").pop();

    if (ln === "tbl") {
      tableIndex += 1;
      bodyOrderIndex += 1;
      const tbl = parseDocxTable(child, tableIndex, bodyOrderIndex);
      bodyItems.push(tbl);
      continue;
    }

    if (ln !== "p") continue;

    bodyParagraphIndex += 1;
    const pStructuralId = `docx:body/p[${bodyParagraphIndex}]`;

    // 1. Inspect paragraph style & list metadata
    const pPr = getDirectChildElements(child, "pPr")[0];
    const pStyleEl = getDirectChildElements(pPr ?? null, "pStyle")[0];
    const styleId = getAttrByLocalName(pStyleEl ?? null, "val") ?? "";
    const styleMeta = stylesMap.get(styleId);
    const numPrEl = getDirectChildElements(pPr ?? null, "numPr")[0];

    let role: DocxParagraphItem["role"] = "paragraph";
    let headingLevel: number | undefined;
    let listInfo: DocxParagraphItem["listInfo"];

    const styleLower = (styleMeta?.name ?? styleId).toLowerCase();
    if (styleLower === "title") {
      role = "title";
    } else if (styleLower.startsWith("heading") || styleMeta?.outlineLevel !== undefined) {
      role = "heading";
      const match = styleLower.match(/heading\s*(\d)/);
      headingLevel = match ? Number(match[1]) : (styleMeta?.outlineLevel ?? 0) + 1;
    } else if (styleLower === "caption") {
      role = "caption";
    } else if (numPrEl) {
      role = "list-item";
      const ilvlEl = getDirectChildElements(numPrEl, "ilvl")[0];
      const numIdEl = getDirectChildElements(numPrEl, "numId")[0];
      const ilvl = getAttrByLocalName(ilvlEl ?? null, "val") ?? "0";
      const numId = getAttrByLocalName(numIdEl ?? null, "val") ?? "0";
      const fmt = numFormats.get(`${numId}:${ilvl}`) ?? { numFmt: "decimal", lvlText: "•" };
      const counterKey = `${numId}:${ilvl}`;
      const nextCount = (listCounters.get(counterKey) ?? 0) + 1;
      listCounters.set(counterKey, nextCount);
      const marker = fmt.numFmt === "bullet" ? "•" : `${nextCount}.`;
      listInfo = {
        listId: numId,
        level: Number(ilvl) || 0,
        format: fmt.numFmt,
        marker,
      };
    }

    const plainText = extractRunTextFromParagraph(child, true);
    if (plainText.length > 0) {
      if (role === "paragraph" && CAPTION_REGEX.test(plainText)) {
        role = "caption";
      }
      bodyOrderIndex += 1;
      bodyItems.push({
        kind: "paragraph",
        structuralId: pStructuralId,
        bodyOrderIndex,
        bodyParagraphIndex,
        section: "body",
        role,
        headingLevel,
        listInfo,
        text: plainText,
      });
    }

    // 2. Native OMML mathematical expressions (<m:oMath>)
    const mathEls = getElementsByLocalName(child, "oMath");
    for (let mIdx = 0; mIdx < mathEls.length; mIdx++) {
      const mEl = mathEls[mIdx]!;
      const ser = serializeOmmlNode(mEl);
      const display = ser.display.replace(/\s+/g, " ").trim();
      const latex = ser.latex.replace(/\s+/g, " ").trim();
      if (display.length > 0) {
        bodyOrderIndex += 1;
        bodyItems.push({
          kind: "math",
          structuralId: `${pStructuralId}/math[${mIdx + 1}]`,
          bodyOrderIndex,
          bodyParagraphIndex,
          displayText: display,
          latexApprox: latex,
          isApproximated: ser.complex,
          notes: ser.complex
            ? "Converted from native DOCX OMML XML with complex structures; verify visual rendering if exact layout is required."
            : "Converted directly from native DOCX OMML XML.",
        });
      }
    }

    // 3. Embedded images & drawings (<w:drawing>)
    const drawingEls = getElementsByLocalName(child, "drawing");
    let imgInPara = 0;
    let unsupInPara = 0;
    let textboxInPara = 0;

    for (const drawingEl of drawingEls) {
      const isFloating = getElementsByLocalName(drawingEl, "anchor").length > 0;
      const extentEl = getElementsByLocalName(drawingEl, "extent")[0];
      const docPrEl = getElementsByLocalName(drawingEl, "docPr")[0];
      const emuWidth = extentEl ? Number(getAttrByLocalName(extentEl, "cx")) || null : null;
      const emuHeight = extentEl ? Number(getAttrByLocalName(extentEl, "cy")) || null : null;
      const altText =
        getAttrByLocalName(docPrEl ?? null, "descr") ??
        getAttrByLocalName(docPrEl ?? null, "name");

      // Check SmartArt inside drawing
      if (getElementsByLocalName(drawingEl, "relIds").length > 0) {
        unsupInPara += 1;
        bodyOrderIndex += 1;
        const msg = `Unsupported SmartArt diagram detected at ${pStructuralId}; PDF-export fallback recommended.`;
        warnings.push(msg);
        bodyItems.push({
          kind: "unsupported",
          structuralId: `${pStructuralId}/unsupported[${unsupInPara}]`,
          bodyOrderIndex,
          bodyParagraphIndex,
          featureKind: "smartart",
          summary: msg,
        });
        continue;
      }

      // Check floating / embedded text boxes (<w:txbxContent>)
      const txbxEls = getElementsByLocalName(drawingEl, "txbxContent");
      if (txbxEls.length > 0) {
        const boxTexts: string[] = [];
        for (const tb of txbxEls) {
          for (const tp of getElementsByLocalName(tb, "p")) {
            const t = extractRunTextFromParagraph(tp, true);
            if (t) boxTexts.push(t);
          }
        }
        const combined = boxTexts.join("\n").trim();
        unsupInPara += 1;
        textboxInPara += 1;
        bodyOrderIndex += 1;
        const msg = `Floating/embedded Word text box detected at ${pStructuralId}${isFloating ? " (wp:anchor floating layout)" : ""}; raw text captured as auxiliary content, but spatial placement requires PDF export.`;
        warnings.push(msg);
        if (combined) {
          auxiliaryItems.push({
            structuralId: `${pStructuralId}/textbox[${textboxInPara}]`,
            section: "floating-textbox",
            partPath: "word/document.xml",
            text: combined,
          });
        }
        bodyItems.push({
          kind: "unsupported",
          structuralId: `${pStructuralId}/unsupported[${unsupInPara}]`,
          bodyOrderIndex,
          bodyParagraphIndex,
          featureKind: "floating-textbox",
          summary: msg,
          recoveredAuxiliaryText: combined || undefined,
        });
        continue;
      }

      // Check embedded/linked image blips (<a:blip>)
      const blipEls = getElementsByLocalName(drawingEl, "blip");
      for (const blip of blipEls) {
        const rEmbed = getAttrByLocalName(blip, "embed");
        const rLink = getAttrByLocalName(blip, "link");
        const rId = rEmbed || rLink;
        if (!rId) continue;

        const rel: OoxmlRelationship | undefined = docRels.get(rId);
        if (!rel || rel.targetMode === "External" || rLink) {
          unsupInPara += 1;
          bodyOrderIndex += 1;
          const msg = `Blocked external/linked image relationship (${rId}) at ${pStructuralId}; external media is never fetched.`;
          warnings.push(msg);
          bodyItems.push({
            kind: "unsupported",
            structuralId: `${pStructuralId}/unsupported[${unsupInPara}]`,
            bodyOrderIndex,
            bodyParagraphIndex,
            featureKind: "external-media-link",
            summary: msg,
            relationshipId: rId,
          });
          continue;
        }

        const mediaPath = rel.resolvedPartPath;
        const mediaBuf = mediaPath ? pkg.entries.get(mediaPath) : undefined;
        if (!mediaPath || !mediaBuf) {
          unsupInPara += 1;
          bodyOrderIndex += 1;
          const msg = `Missing embedded media part "${mediaPath ?? rel.target}" referenced by ${rId} at ${pStructuralId}.`;
          warnings.push(msg);
          bodyItems.push({
            kind: "unsupported",
            structuralId: `${pStructuralId}/unsupported[${unsupInPara}]`,
            bodyOrderIndex,
            bodyParagraphIndex,
            featureKind: "missing-media-part",
            summary: msg,
            relationshipId: rId,
            mediaPartPath: mediaPath ?? undefined,
          });
          continue;
        }

        const inspected = inspectEmbeddedImageBytes(mediaBuf, mediaPath, options.limits);
        warnings.push(...inspected.warnings);
        const imgSha = crypto.createHash("sha256").update(mediaBuf).digest("hex");

        imgInPara += 1;
        bodyOrderIndex += 1;
        const imgStructId = `${pStructuralId}/img[${imgInPara}]`;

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
          const safeName = `docx-asset-${String(savedAssetSeq).padStart(3, "0")}-${rId.replace(/[^a-zA-Z0-9_-]/g, "")}${safeExt}`;
          fs.writeFileSync(path.join(options.assetOutputDir, safeName), mediaBuf);
          savedRelPath = safeName;
        }

        if (isFloating) {
          warnings.push(
            `Floating image (wp:anchor, ${rId}) at ${imgStructId}: exact anchor visual flow relative to text is not rendered natively.`
          );
        }

        bodyItems.push({
          kind: "image",
          structuralId: imgStructId,
          bodyOrderIndex,
          bodyParagraphIndex,
          relationshipId: rId,
          mediaPartPath: mediaPath,
          placement: isFloating ? "floating-anchor" : "inline",
          emuWidth,
          emuHeight,
          altText,
          associatedCaption: null,
          imageSha256: imgSha,
          encodedBytes: mediaBuf.length,
          inspected,
          savedRelativePath: savedRelPath,
        });
      }
    }

    // 4. Embedded OLE objects (<w:object> / <o:OLEObject>)
    const oleEls = getElementsByLocalName(child, "object");
    for (const ole of oleEls) {
      const oleObj = getElementsByLocalName(ole, "OLEObject")[0];
      const progId = getAttrByLocalName(oleObj ?? null, "ProgID") ?? "unknown-OLE";
      unsupInPara += 1;
      bodyOrderIndex += 1;
      const msg = `Unsupported embedded OLE object (ProgID="${progId}") at ${pStructuralId}; never executed. Export to PDF for visual recovery.`;
      warnings.push(msg);
      bodyItems.push({
        kind: "unsupported",
        structuralId: `${pStructuralId}/unsupported[${unsupInPara}]`,
        bodyOrderIndex,
        bodyParagraphIndex,
        featureKind: "ole-object",
        summary: msg,
      });
    }
  }

  // Link adjacent caption paragraphs to preceding embedded images
  for (let i = 0; i < bodyItems.length; i++) {
    const item = bodyItems[i]!;
    if (item.kind !== "image") continue;
    const next = bodyItems[i + 1];
    if (next && next.kind === "paragraph" && (next.role === "caption" || CAPTION_REGEX.test(next.text))) {
      item.associatedCaption = next.text;
    } else if (i > 0) {
      const prev = bodyItems[i - 1];
      if (prev && prev.kind === "paragraph" && (prev.role === "caption" || CAPTION_REGEX.test(prev.text))) {
        item.associatedCaption = prev.text;
      }
    }
  }

  // 5. Extract auxiliary parts strictly separated from document body (headers, footers, comments, footnotes)
  const extractAuxPart = (partPath: string, section: DocxAuxiliaryTextItem["section"]) => {
    const buf = pkg.entries.get(partPath);
    if (!buf) return;
    const xml = parseSafeXml(buf, partPath, options.limits?.maxXmlBytes);
    if (section === "comment") {
      for (const cEl of getElementsByLocalName(xml.documentElement, "comment")) {
        const cid = getAttrByLocalName(cEl, "id") ?? "0";
        const author = getAttrByLocalName(cEl, "author") ?? undefined;
        const lines = getElementsByLocalName(cEl, "p")
          .map((p) => extractRunTextFromParagraph(p, true))
          .filter(Boolean);
        if (lines.length > 0) {
          auxiliaryItems.push({
            structuralId: `docx:comment[id=${cid}]`,
            section: "comment",
            partPath,
            author,
            text: lines.join("\n"),
          });
        }
      }
      return;
    }
    if (section === "footnote" || section === "endnote") {
      const tagName = section;
      for (const noteEl of getElementsByLocalName(xml.documentElement, tagName)) {
        const nid = getAttrByLocalName(noteEl, "id") ?? "0";
        const noteType = (getAttrByLocalName(noteEl, "type") ?? "").toLowerCase();
        // Skip Word's built-in separator / continuationSeparator placeholder notes (id=-1 or 0)
        if (
          noteType === "separator" ||
          noteType === "continuationseparator" ||
          nid === "-1" ||
          nid === "0"
        ) {
          continue;
        }
        const lines = getElementsByLocalName(noteEl, "p")
          .map((p) => extractRunTextFromParagraph(p, true))
          .filter(Boolean);
        if (lines.length > 0) {
          auxiliaryItems.push({
            structuralId: `docx:${section}[id=${nid}]`,
            section,
            partPath,
            text: lines.join("\n"),
          });
        }
      }
      return;
    }
    const baseName = path.posix.basename(partPath);
    const pEls = getElementsByLocalName(xml.documentElement, "p");
    for (let xmlIdx = 0; xmlIdx < pEls.length; xmlIdx++) {
      const t = extractRunTextFromParagraph(pEls[xmlIdx]!, true);
      if (!t) continue;
      auxiliaryItems.push({
        structuralId: `docx:${section}[${baseName}]/p[${xmlIdx + 1}]`,
        section,
        partPath,
        text: t,
      });
    }
  };

  for (const partPath of [...pkg.entries.keys()].sort()) {
    if (/^word\/header\d*\.xml$/i.test(partPath)) extractAuxPart(partPath, "header");
    else if (/^word\/footer\d*\.xml$/i.test(partPath)) extractAuxPart(partPath, "footer");
    else if (/^word\/comments\.xml$/i.test(partPath)) extractAuxPart(partPath, "comment");
    else if (/^word\/footnotes\.xml$/i.test(partPath)) extractAuxPart(partPath, "footnote");
    else if (/^word\/endnotes\.xml$/i.test(partPath)) extractAuxPart(partPath, "endnote");
  }

  return {
    filename: pkg.filename,
    filePath: pkg.filePath,
    fileSizeBytes: pkg.fileSizeBytes,
    fileHashSha256: pkg.fileHashSha256,
    processingDurationMs: Number((performance.now() - start).toFixed(2)),
    zipEntryCount: pkg.entryCount,
    totalDecompressedBytes: pkg.totalDecompressedBytes,
    paragraphNumberingConvention:
      "Top-level <w:body> paragraphs are numbered sequentially (docx:body/p[1..N]). Tables are numbered separately (docx:body/tbl[1..T]) with cell-scoped coordinates (docx:body/tbl[t]/r[r]/c[c]) rather than flattening table cells into top-level paragraph indices. Headers, footers, comments, footnotes, and floating text boxes are stored in auxiliaryItems with explicit part-scoped IDs.",
    bodyItems,
    auxiliaryItems,
    warnings,
    limitations,
  };
}
