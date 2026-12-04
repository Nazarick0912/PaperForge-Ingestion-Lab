import {
  bboxArea,
  bboxesCloseOrOverlap,
  bboxHeight,
  bboxOverlapRatioOfFirst,
  bboxWidth,
  expandBBox,
  horizontalOverlapFraction,
  unionBBox,
} from "./geometry.js";
import type {
  EmbeddedImageCandidate,
  NativeTextBlock,
  NormalizedBBox,
  PageRouting,
  ProposedVisualRegion,
  TableCandidate,
  UnsupportedVisualOperatorRecord,
  VectorDrawingCandidate,
  VisualRegionKind,
} from "./schema.js";

export interface RawVectorPrimitive {
  bbox: NormalizedBBox;
  hasStroke: boolean;
  hasFill: boolean;
  hasCurves: boolean;
  isWhiteOrNearWhiteFillOnly: boolean;
  segmentCount: number;
}

export interface PageVisualInputs {
  pageNumber: number;
  extractedNativeText: string;
  nativeTextBlocks: NativeTextBlock[];
  embeddedImages: EmbeddedImageCandidate[];
  vectorPrimitives: RawVectorPrimitive[];
  externalTables?: TableCandidate[];
  unsupportedVisualOperators?: UnsupportedVisualOperatorRecord[];
  nonWhitePixelFraction?: number;
}

export interface PageVisualDetectionOutput {
  pageNumber: number;
  embeddedImageCandidates: EmbeddedImageCandidate[];
  vectorDrawingCandidates: VectorDrawingCandidate[];
  tableCandidates: TableCandidate[];
  proposedVisualRegions: ProposedVisualRegion[];
  pageRouting: PageRouting;
  routingReasons: string[];
  limitations: string[];
}

const CAPTION_REGEX =
  /^\s*(fig(ure)?|table|tbl|diagram|chart|graph|exhibit|plate|scheme|map|image|photo|illustration)\s*[\dA-Za-z.:-]/i;

const MATH_SYMBOL_REGEX = /[∫∑∏√±×÷≤≥≠≈≡∞∂∇α-ωΑ-Ω→←↔⇒⇔∈∉⊂⊃∪∩∀∃°∠⊥∥]/g;

function quantizeSignature(b: NormalizedBBox, kind: string, contentHash?: string): string {
  const q = (v: number) => Math.round(v * 50); // 2% grid quantization
  const pos = `${kind}:${q(b.x0)},${q(b.y0)},${q(b.x1)},${q(b.y1)}`;
  return contentHash ? `${pos}#${contentHash}` : pos;
}

function quantizePositionOnly(b: NormalizedBBox, kind: string): string {
  const q = (v: number) => Math.round(v * 50);
  return `${kind}:${q(b.x0)},${q(b.y0)},${q(b.x1)},${q(b.y1)}`;
}

function isNearEdgeMargin(b: NormalizedBBox): boolean {
  return b.y1 <= 0.14 || b.y0 >= 0.86 || b.x1 <= 0.12 || b.x0 >= 0.88;
}

function isThinRule(b: NormalizedBBox): boolean {
  const w = bboxWidth(b);
  const h = bboxHeight(b);
  return (h <= 0.005 && w >= 0.03) || (w <= 0.005 && h >= 0.03);
}

function isHorizontalRule(b: NormalizedBBox): boolean {
  return bboxHeight(b) <= 0.007 && bboxWidth(b) >= 0.04;
}

function isVerticalRule(b: NormalizedBBox): boolean {
  return bboxWidth(b) <= 0.007 && bboxHeight(b) >= 0.025;
}

function countDistinctLevels(values: number[], tol: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  let count = 1;
  let last = sorted[0]!;
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]! - last > tol) {
      count++;
      last = sorted[i]!;
    }
  }
  return count;
}

function analyzeTextQuality(text: string, blocks: NativeTextBlock[]): {
  nonWsChars: number;
  corruptedCharCount: number;
  corruptedRatio: number;
  mathSymbolCount: number;
  fragmentedShortBlocks: number;
} {
  const nonWs = text.replace(/\s+/g, "");
  const nonWsChars = nonWs.length;
  let corruptedCharCount = 0;
  for (const ch of nonWs) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code === 0xfffd ||
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    ) {
      corruptedCharCount++;
    }
  }
  const mathMatches = text.match(MATH_SYMBOL_REGEX);
  const mathSymbolCount = mathMatches ? mathMatches.length : 0;
  const fragmentedShortBlocks = blocks.filter((b) => b.text.trim().length <= 2).length;
  return {
    nonWsChars,
    corruptedCharCount,
    corruptedRatio: nonWsChars > 0 ? corruptedCharCount / nonWsChars : 0,
    mathSymbolCount,
    fragmentedShortBlocks,
  };
}

function clusterVectorPrimitives(
  pageNumber: number,
  primitives: RawVectorPrimitive[],
  textBlocks: NativeTextBlock[]
): {
  vectorCandidates: VectorDrawingCandidate[];
  heuristicTables: TableCandidate[];
} {
  // Filter out pure full-page background white fills and microscopic invisible specks
  const filtered = primitives.filter((p) => {
    const area = bboxArea(p.bbox);
    const w = bboxWidth(p.bbox);
    const h = bboxHeight(p.bbox);
    if (p.isWhiteOrNearWhiteFillOnly && !p.hasStroke && area > 0.6) return false;
    if (w < 0.002 && h < 0.002) return false;
    return true;
  });

  if (filtered.length === 0) {
    return { vectorCandidates: [], heuristicTables: [] };
  }

  // Union-find spatial clustering
  const n = filtered.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    let cur = i;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const unite = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  // Do not let page-spanning frame borders merge unrelated items on the whole page
  const isPageBorderFrame = (p: RawVectorPrimitive): boolean => {
    const w = bboxWidth(p.bbox);
    const h = bboxHeight(p.bbox);
    return w > 0.85 && h > 0.85 && p.hasStroke && !p.hasFill;
  };

  const gapX = 0.02;
  const gapY = 0.018;
  for (let i = 0; i < n; i++) {
    const pi = filtered[i]!;
    if (isPageBorderFrame(pi)) continue;
    for (let j = i + 1; j < n; j++) {
      const pj = filtered[j]!;
      if (isPageBorderFrame(pj)) continue;
      if (bboxesCloseOrOverlap(pi.bbox, pj.bbox, gapX, gapY)) {
        unite(i, j);
      }
    }
  }

  // Also merge booktabs-style horizontal rules stacked vertically with shared horizontal span
  // if they form a table without vertical connecting lines!
  for (let i = 0; i < n; i++) {
    const pi = filtered[i]!;
    if (!isHorizontalRule(pi.bbox) || bboxWidth(pi.bbox) < 0.25) continue;
    for (let j = i + 1; j < n; j++) {
      const pj = filtered[j]!;
      if (!isHorizontalRule(pj.bbox) || bboxWidth(pj.bbox) < 0.25) continue;
      const hOverlap = horizontalOverlapFraction(pi.bbox, pj.bbox);
      const yDist = Math.abs((pi.bbox.y0 + pi.bbox.y1) / 2 - (pj.bbox.y0 + pj.bbox.y1) / 2);
      if (hOverlap >= 0.8 && yDist <= 0.14) {
        unite(i, j);
      }
    }
  }

  const groups = new Map<number, RawVectorPrimitive[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const arr = groups.get(r);
    if (arr) arr.push(filtered[i]!);
    else groups.set(r, [filtered[i]!]);
  }

  const vectorCandidates: VectorDrawingCandidate[] = [];
  const heuristicTables: TableCandidate[] = [];
  let vIdx = 0;
  let tIdx = 0;

  for (const prims of groups.values()) {
    let bbox = prims[0]!.bbox;
    let hasStroke = false;
    let hasFill = false;
    let hasCurves = false;
    let whiteFillOnlyCount = 0;
    const hLinesY: number[] = [];
    const vLinesX: number[] = [];
    let rectLikeCount = 0;

    for (const p of prims) {
      bbox = unionBBox(bbox, p.bbox);
      if (p.hasStroke) hasStroke = true;
      if (p.hasFill) hasFill = true;
      if (p.hasCurves) hasCurves = true;
      if (p.isWhiteOrNearWhiteFillOnly && !p.hasStroke) whiteFillOnlyCount++;
      if (isHorizontalRule(p.bbox)) {
        hLinesY.push((p.bbox.y0 + p.bbox.y1) / 2);
      } else if (isVerticalRule(p.bbox)) {
        vLinesX.push((p.bbox.x0 + p.bbox.x1) / 2);
      } else if (!p.hasCurves && bboxWidth(p.bbox) >= 0.03 && bboxHeight(p.bbox) >= 0.012) {
        // Stroked/filled cell rectangle can contribute horizontal & vertical grid edges
        rectLikeCount++;
        hLinesY.push(p.bbox.y0, p.bbox.y1);
        vLinesX.push(p.bbox.x0, p.bbox.x1);
      }
    }

    // Discard cluster made purely of white-only background fills
    if (whiteFillOnlyCount === prims.length) continue;

    const w = bboxWidth(bbox);
    const h = bboxHeight(bbox);
    const area = bboxArea(bbox);
    const notes: string[] = [];

    // Discard isolated page border frames
    if (prims.length <= 2 && w > 0.85 && h > 0.85 && hasStroke && !hasFill) {
      continue;
    }

    // Check if this is an isolated decorative/separator rule (single thin line, not a fraction bar)
    const isSingleThinRule = prims.length <= 2 && isThinRule(bbox);
    let isFractionBar = false;
    if (isSingleThinRule && h <= 0.007 && w >= 0.015 && w <= 0.4) {
      // A real math fraction bar sits between a compact numerator above AND a compact denominator below,
      // both roughly bounded by the bar's horizontal span (unlike a heading underline sitting above body prose).
      const numerators = textBlocks.filter(
        (tb) =>
          tb.text.trim().length <= 35 &&
          bboxWidth(tb.bbox) <= Math.max(w * 1.45, 0.12) &&
          tb.bbox.y1 <= bbox.y0 + 0.006 &&
          bbox.y0 - tb.bbox.y1 <= 0.025 &&
          horizontalOverlapFraction(tb.bbox, bbox) >= 0.35
      );
      const denominators = textBlocks.filter(
        (tb) =>
          tb.text.trim().length <= 35 &&
          bboxWidth(tb.bbox) <= Math.max(w * 1.45, 0.12) &&
          tb.bbox.y0 >= bbox.y1 - 0.004 &&
          tb.bbox.y0 - bbox.y1 <= 0.025 &&
          horizontalOverlapFraction(tb.bbox, bbox) >= 0.35
      );
      // Exclude heading underlines where the bar sits directly across the bottom of a heading line
      // with a bulleted or wide body line underneath
      if (numerators.length > 0 && denominators.length > 0) {
        const hasUnderlineOverlap = numerators.some(
          (tb) =>
            tb.bbox.y1 > bbox.y0 + 0.001 &&
            Math.abs(bboxWidth(tb.bbox) - w) < 0.03 &&
            tb.text.trim().split(/\s+/).length >= 2
        );
        if (!hasUnderlineOverlap) {
          isFractionBar = true;
          notes.push("fraction-bar-with-stacked-text");
        }
      }
    }

    if (isSingleThinRule && !isFractionBar) {
      // Header/footer rule or underline or answer line — skip unless part of a multi-line structure
      continue;
    }

    // EXP-06 inline math accent check:
    // Tiny vector primitive (e.g., 12x1.2 pt overbar on X-bar, vector hat/tilde/arrow)
    // sitting directly above or overlapping a native text line must NOT produce a tiny isolated micro-crop;
    // preserve original coords and tag for contextual line/expression expansion.
    let isInlineMathAccent = false;
    if (prims.length <= 2 && w <= 0.032 && h <= 0.012 && !isFractionBar) {
      const adjacentMathLine = textBlocks.find((tb) => {
        const horizClose = tb.bbox.x0 - 0.015 <= bbox.x1 && tb.bbox.x1 + 0.015 >= bbox.x0;
        const aboveOrInside =
          (tb.bbox.y0 >= bbox.y0 - 0.012 && tb.bbox.y0 - bbox.y1 <= 0.016) ||
          bboxOverlapRatioOfFirst(bbox, tb.bbox) >= 0.2;
        return horizClose && aboveOrInside;
      });
      if (adjacentMathLine) {
        isInlineMathAccent = true;
        notes.push("inline-math-accent-expanded-to-line");
        notes.push(`raw-accent-bbox(${bbox.x0},${bbox.y0},${bbox.x1},${bbox.y1})`);
      }
    }

    // Check if cluster is a series of blank answer writing lines (many equal-width horizontal lines, no vertical lines, no text inside)
    const distinctH = countDistinctLevels(hLinesY, 0.008);
    const distinctV = countDistinctLevels(vLinesX, 0.008);
    const overlappingText = textBlocks.filter((tb) => bboxOverlapRatioOfFirst(tb.bbox, bbox) >= 0.3);

    if (distinctH >= 3 && distinctV === 0 && !hasCurves && !hasFill && overlappingText.length <= 1) {
      notes.push("blank-answer-lines-candidate");
      // Keep as decorative rather than dropping silently so audit sees why it wasn't cropped
      vIdx++;
      vectorCandidates.push({
        id: `p${pageNumber}-vec-${vIdx}`,
        bbox,
        primitiveCount: prims.length,
        hasStroke,
        hasFill,
        hasCurves,
        isGridLike: false,
        isDecorativeCandidate: true,
        notes,
      });
      continue;
    }

    // Grid / table heuristic:
    // Case 1: Ruled table (>= 3 distinct horizontal edges & >= 3 distinct vertical edges, with text inside)
    // Case 2: Booktabs-style table (>= 3 horizontal rules spanning >= 0.25 width & multi-column text inside)
    let isGridLike = false;
    if (distinctH >= 3 && distinctV >= 3 && overlappingText.length >= 4 && w >= 0.2 && h >= 0.06) {
      // Distinguish flowchart (boxes with connecting arrows/lines in 1 column) from multi-column table:
      // Count distinct X starts of text blocks inside bbox
      const textXLevels = countDistinctLevels(
        overlappingText.map((t) => t.bbox.x0),
        0.04
      );
      const textYLevels = countDistinctLevels(
        overlappingText.map((t) => (t.bbox.y0 + t.bbox.y1) / 2),
        0.015
      );
      if (textXLevels >= 2 && textYLevels >= 2) {
        isGridLike = true;
        notes.push(`ruled-grid(hLevels=${distinctH},vLevels=${distinctV},textCols=${textXLevels},textRows=${textYLevels})`);
      }
    } else if (distinctH >= 3 && w >= 0.3 && h >= 0.06 && overlappingText.length >= 6 && !hasCurves) {
      const textXLevels = countDistinctLevels(
        overlappingText.map((t) => t.bbox.x0),
        0.04
      );
      const textYLevels = countDistinctLevels(
        overlappingText.map((t) => (t.bbox.y0 + t.bbox.y1) / 2),
        0.015
      );
      if (textXLevels >= 2 && textYLevels >= 3) {
        isGridLike = true;
        notes.push(`horizontal-ruled-table(hLevels=${distinctH},textCols=${textXLevels},textRows=${textYLevels})`);
      }
    }

    // Check for text-highlight / shaded callout box (single filled rect containing prose, no other graphics)
    const isSingleShadedBox =
      prims.length <= 2 &&
      rectLikeCount <= 2 &&
      !hasCurves &&
      !isGridLike &&
      overlappingText.length >= 2 &&
      area >= 0.02;
    if (isSingleShadedBox) {
      notes.push("shaded-text-box-or-callout");
    }

    if (isFractionBar) {
      // Expand to capture numerator and denominator text
      let eqBBox = bbox;
      for (const tb of textBlocks) {
        if (bboxesCloseOrOverlap(tb.bbox, bbox, 0.03, 0.025)) {
          eqBBox = unionBBox(eqBBox, tb.bbox);
        }
      }
      bbox = eqBBox;
    }

    vIdx++;
    vectorCandidates.push({
      id: `p${pageNumber}-vec-${vIdx}`,
      bbox,
      primitiveCount: prims.length,
      hasStroke,
      hasFill,
      hasCurves,
      isGridLike,
      isDecorativeCandidate: false,
      notes: notes.length > 0 ? notes : undefined,
    });

    if (isGridLike) {
      tIdx++;
      heuristicTables.push({
        id: `p${pageNumber}-tbl-${tIdx}`,
        bbox,
        rowCount: Math.max(1, distinctH - 1),
        colCount: distinctV >= 2 ? distinctV - 1 : undefined,
        source: "vector-grid-heuristic",
        confidenceNote: notes.join("; "),
      });
    }
  }

  return { vectorCandidates, heuristicTables };
}

export function detectDocumentVisualRegions(
  docSlug: string,
  pagesInput: PageVisualInputs[]
): PageVisualDetectionOutput[] {
  const totalPages = pagesInput.length;

  // Step 1: Per-page vector clustering + initial image preparation
  const perPageData = pagesInput.map((p) => {
    const images = p.embeddedImages.map((img) => ({
      ...img,
      isFullPageCandidate:
        bboxArea(img.bbox) >= 0.72 ||
        (bboxWidth(img.bbox) >= 0.85 && bboxHeight(img.bbox) >= 0.82),
      isDecorativeCandidate: img.isDecorativeCandidate,
      notes: img.notes ? [...img.notes] : [],
    }));
    const { vectorCandidates, heuristicTables } = clusterVectorPrimitives(
      p.pageNumber,
      p.vectorPrimitives,
      p.nativeTextBlocks
    );
    const tables = [...(p.externalTables ?? []), ...heuristicTables];
    return {
      input: p,
      images,
      vectorCandidates,
      tables,
    };
  });

  // Step 2: Cross-page repeated decorative element detection (only for multi-page docs >= 3 pages)
  // EXP-06 policy: For embedded images, require BOTH repeated position AND matching visual contentHash
  // (when available) before suppressing as decorative. Distinct images at a repeated margin slot are
  // retained conservatively as `uncertain` instead of being silently dropped.
  if (totalPages >= 3) {
    const sigPageCounts = new Map<string, Set<number>>();
    const posOnlyPageCounts = new Map<string, Set<number>>();
    const registerMap = (map: Map<string, Set<number>>, key: string, pageNum: number) => {
      let s = map.get(key);
      if (!s) {
        s = new Set<number>();
        map.set(key, s);
      }
      s.add(pageNum);
    };

    for (const p of perPageData) {
      for (const img of p.images) {
        if (!img.isFullPageCandidate && (bboxArea(img.bbox) <= 0.08 || isNearEdgeMargin(img.bbox))) {
          registerMap(sigPageCounts, quantizeSignature(img.bbox, "img", img.contentHash), p.input.pageNumber);
          registerMap(posOnlyPageCounts, quantizePositionOnly(img.bbox, "img"), p.input.pageNumber);
        }
      }
      for (const vec of p.vectorCandidates) {
        if (!vec.isGridLike && (bboxArea(vec.bbox) <= 0.08 || isNearEdgeMargin(vec.bbox))) {
          registerMap(sigPageCounts, quantizeSignature(vec.bbox, "vec"), p.input.pageNumber);
        }
      }
    }

    const repeatThreshold = Math.max(3, Math.ceil(totalPages * 0.45));
    for (const p of perPageData) {
      for (const img of p.images) {
        if (img.isFullPageCandidate) continue;
        const smallOrMargin = bboxArea(img.bbox) <= 0.08 || isNearEdgeMargin(img.bbox);
        if (!smallOrMargin) continue;
        const contentKey = quantizeSignature(img.bbox, "img", img.contentHash);
        const posKey = quantizePositionOnly(img.bbox, "img");
        const contentHits = sigPageCounts.get(contentKey)?.size ?? 0;
        const posHits = posOnlyPageCounts.get(posKey)?.size ?? 0;

        if (contentHits >= repeatThreshold) {
          img.isDecorativeCandidate = true;
          img.notes.push(
            img.contentHash
              ? `repeated-content-and-position-across-${contentHits}-of-${totalPages}-pages(hash=${img.contentHash.slice(0, 8)})`
              : `repeated-position-across-${contentHits}-of-${totalPages}-pages`
          );
        } else if (img.contentHash && posHits >= repeatThreshold) {
          img.isDecorativeCandidate = false;
          img.notes.push(
            `distinct-image-at-repeated-slot(posHits=${posHits},contentHits=${contentHits},hash=${img.contentHash.slice(0, 8)}); retained-conservatively-as-uncertain`
          );
        }
      }
      for (const vec of p.vectorCandidates) {
        const sig = quantizeSignature(vec.bbox, "vec");
        const pagesHit = sigPageCounts.get(sig)?.size ?? 0;
        if (pagesHit >= repeatThreshold && !vec.isGridLike && (bboxArea(vec.bbox) <= 0.08 || isNearEdgeMargin(vec.bbox))) {
          vec.isDecorativeCandidate = true;
          vec.notes = [...(vec.notes ?? []), `repeated-across-${pagesHit}-of-${totalPages}-pages`];
        }
      }
    }
  }

  // Step 3: Per-page region proposal & routing classification
  return perPageData.map((p): PageVisualDetectionOutput => {
    const pageNum = p.input.pageNumber;
    const textQuality = analyzeTextQuality(p.input.extractedNativeText, p.input.nativeTextBlocks);
    const routingReasons: string[] = [];
    const limitations: string[] = [];

    // Compute total non-decorative raster coverage (handles tiled scan strips!)
    let totalRasterArea = 0;
    let rasterUnion: NormalizedBBox | null = null;
    for (const img of p.images) {
      if (img.isDecorativeCandidate) continue;
      totalRasterArea += bboxArea(img.bbox);
      rasterUnion = rasterUnion ? unionBBox(rasterUnion, img.bbox) : img.bbox;
    }
    const hasFullPageImage =
      p.images.some((i) => i.isFullPageCandidate && !i.isDecorativeCandidate) ||
      (totalRasterArea >= 0.72 && rasterUnion !== null && bboxArea(rasterUnion) >= 0.72);

    // Check blank page first
    const nonDecorativeImages = p.images.filter((i) => !i.isDecorativeCandidate);
    const nonDecorativeVectors = p.vectorCandidates.filter((v) => !v.isDecorativeCandidate);
    const nonWhiteFrac = p.input.nonWhitePixelFraction;

    if (
      textQuality.nonWsChars === 0 &&
      nonDecorativeImages.length === 0 &&
      nonDecorativeVectors.length === 0 &&
      p.tables.length === 0 &&
      (nonWhiteFrac === undefined || nonWhiteFrac < 0.001)
    ) {
      routingReasons.push("Zero native text, zero visual candidates, and blank rendered page canvas.");
      return {
        pageNumber: pageNum,
        embeddedImageCandidates: p.images,
        vectorDrawingCandidates: p.vectorCandidates,
        tableCandidates: p.tables,
        proposedVisualRegions: [],
        pageRouting: "blank-page",
        routingReasons,
        limitations,
      };
    }

    // Check full-page-vision (scanned / image-only page or outlined text with no text layer)
    if (hasFullPageImage && textQuality.nonWsChars < 50) {
      for (const img of nonDecorativeImages) {
        if (img.lowResolutionWarning) {
          limitations.push(`${img.id}: ${img.lowResolutionWarning}`);
        }
      }
      routingReasons.push(
        `Full-page raster coverage (totalRasterArea=${totalRasterArea.toFixed(2)}) with negligible native text (${textQuality.nonWsChars} non-whitespace chars).`
      );
      const region: ProposedVisualRegion = {
        id: `${docSlug}-p${String(pageNum).padStart(2, "0")}-r01-fullpage`,
        kind: "full-page",
        bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
        includedForVision: true,
        isDecorative: false,
        reasons: ["Full-page raster scan / image-only page requires whole-page vision understanding."],
        sourceCandidateIds: nonDecorativeImages.map((i) => i.id),
      };
      return {
        pageNumber: pageNum,
        embeddedImageCandidates: p.images,
        vectorDrawingCandidates: p.vectorCandidates,
        tableCandidates: p.tables,
        proposedVisualRegions: [region],
        pageRouting: "full-page-vision",
        routingReasons,
        limitations,
      };
    }

    if (textQuality.nonWsChars < 20 && (nonWhiteFrac !== undefined && nonWhiteFrac >= 0.005)) {
      routingReasons.push(
        `Negligible native text (${textQuality.nonWsChars} chars) but substantial visible ink on rendered page (nonWhitePixels=${(nonWhiteFrac * 100).toFixed(2)}%).`
      );
      const region: ProposedVisualRegion = {
        id: `${docSlug}-p${String(pageNum).padStart(2, "0")}-r01-fullpage`,
        kind: "full-page",
        bbox: { x0: 0, y0: 0, x1: 1, y1: 1 },
        includedForVision: true,
        isDecorative: false,
        reasons: ["Visible non-text content without native text layer; escalating to full-page vision."],
        sourceCandidateIds: [
          ...nonDecorativeImages.map((i) => i.id),
          ...nonDecorativeVectors.map((v) => v.id),
        ],
      };
      return {
        pageNumber: pageNum,
        embeddedImageCandidates: p.images,
        vectorDrawingCandidates: p.vectorCandidates,
        tableCandidates: p.tables,
        proposedVisualRegions: [region],
        pageRouting: "full-page-vision",
        routingReasons,
        limitations,
      };
    }

    // Build proposed visual regions by merging overlapping/adjacent non-decorative candidates
    interface Seed {
      bbox: NormalizedBBox;
      originalBbox?: NormalizedBBox;
      expansionNotes: string[];
      kind: VisualRegionKind;
      ids: string[];
      reasons: string[];
      isDecorative: boolean;
    }

    const seeds: Seed[] = [];

    for (const img of p.images) {
      if (img.lowResolutionWarning) {
        limitations.push(`${img.id}: ${img.lowResolutionWarning}`);
      }
      if (img.isDecorativeCandidate) {
        seeds.push({
          bbox: img.bbox,
          expansionNotes: [],
          kind: "decorative",
          ids: [img.id],
          reasons: img.notes.length > 0 ? img.notes : ["Marked as decorative image candidate"],
          isDecorative: true,
        });
      } else {
        const isDistinctAtRepeatedSlot = img.notes.some((n) => n.includes("distinct-image-at-repeated-slot"));
        seeds.push({
          bbox: img.bbox,
          expansionNotes: [],
          kind: img.isFullPageCandidate
            ? "full-page"
            : isDistinctAtRepeatedSlot
              ? "uncertain"
              : "embedded-image",
          ids: [img.id],
          reasons: [
            `Embedded raster image (${img.pixelWidth ?? "?"}x${img.pixelHeight ?? "?"} px, nativeDpi=${img.effectiveNativeDpi ?? "?"}, normArea=${bboxArea(img.bbox).toFixed(3)})`,
            ...img.notes,
          ],
          isDecorative: false,
        });
      }
    }

    for (const tbl of p.tables) {
      seeds.push({
        bbox: tbl.bbox,
        expansionNotes: [],
        kind: "table",
        ids: [tbl.id],
        reasons: [`Table candidate via ${tbl.source}${tbl.confidenceNote ? `: ${tbl.confidenceNote}` : ""}`],
        isDecorative: false,
      });
    }

    for (const vec of p.vectorCandidates) {
      // Skip if already represented by a table seed with high overlap
      if (
        vec.isGridLike &&
        p.tables.some((t) => bboxOverlapRatioOfFirst(vec.bbox, t.bbox) >= 0.7)
      ) {
        continue;
      }
      if (vec.isDecorativeCandidate) {
        seeds.push({
          bbox: vec.bbox,
          expansionNotes: [],
          kind: "decorative",
          ids: [vec.id],
          reasons: vec.notes ?? ["Marked as decorative vector candidate"],
          isDecorative: true,
        });
        continue;
      }
      const isCalloutOnly = vec.notes?.includes("shaded-text-box-or-callout") ?? false;
      const isFraction = vec.notes?.includes("fraction-bar-with-stacked-text") ?? false;
      const isInlineAccent = vec.notes?.includes("inline-math-accent-expanded-to-line") ?? false;

      if (isInlineAccent) {
        // Expand tiny math accent primitive to enclosing text line(s) for contextual crop,
        // preserving originalBbox explicitly.
        let ctxBBox = vec.bbox;
        const matchedLines: string[] = [];
        for (const tb of p.input.nativeTextBlocks) {
          const horizClose = tb.bbox.x0 - 0.015 <= vec.bbox.x1 && tb.bbox.x1 + 0.015 >= vec.bbox.x0;
          const aboveOrInside =
            (tb.bbox.y0 >= vec.bbox.y0 - 0.012 && tb.bbox.y0 - vec.bbox.y1 <= 0.016) ||
            bboxOverlapRatioOfFirst(vec.bbox, tb.bbox) >= 0.2;
          if (horizClose && aboveOrInside) {
            ctxBBox = unionBBox(ctxBBox, tb.bbox);
            matchedLines.push(tb.text.slice(0, 60));
          }
        }
        seeds.push({
          bbox: ctxBBox,
          originalBbox: vec.bbox,
          expansionNotes: [
            `Expanded inline math accent (${vec.id}, raw ${bboxWidth(vec.bbox).toFixed(4)}x${bboxHeight(vec.bbox).toFixed(4)}) to enclosing text line context: "${matchedLines.join(" / ")}"`,
          ],
          kind: "equation-candidate",
          ids: [vec.id],
          reasons: [
            "Tiny vector math accent (e.g. overbar/hat) adjacent to text; expanded to full expression/line context rather than emitting isolated micro-crop",
          ],
          isDecorative: false,
        });
        continue;
      }

      seeds.push({
        bbox: vec.bbox,
        expansionNotes: [],
        kind: isFraction ? "equation-candidate" : isCalloutOnly ? "uncertain" : "vector-graphic",
        ids: [vec.id],
        reasons: [
          isFraction
            ? "Vector fraction bar with stacked numerator/denominator text"
            : isCalloutOnly
              ? `Single shaded/bordered box containing text (${vec.primitiveCount} primitives); kept as uncertain`
              : `Clustered vector drawing (${vec.primitiveCount} primitives, curves=${vec.hasCurves})`,
        ],
        isDecorative: false,
      });
    }

    // Merge overlapping / closely adjacent non-decorative seeds
    const activeSeeds = seeds.filter((s) => !s.isDecorative);
    const decoSeeds = seeds.filter((s) => s.isDecorative);

    const mergedActive: Seed[] = [];
    const used = new Array<boolean>(activeSeeds.length).fill(false);

    for (let i = 0; i < activeSeeds.length; i++) {
      if (used[i]) continue;
      used[i] = true;
      let cur: Seed = {
        ...activeSeeds[i]!,
        ids: [...activeSeeds[i]!.ids],
        reasons: [...activeSeeds[i]!.reasons],
        expansionNotes: [...activeSeeds[i]!.expansionNotes],
      };
      let changed = true;
      while (changed) {
        changed = false;
        for (let j = 0; j < activeSeeds.length; j++) {
          if (used[j]) continue;
          const other = activeSeeds[j]!;
          if (bboxesCloseOrOverlap(cur.bbox, other.bbox, 0.015, 0.015)) {
            used[j] = true;
            cur.bbox = unionBBox(cur.bbox, other.bbox);
            if (!cur.originalBbox && other.originalBbox) {
              cur.originalBbox = other.originalBbox;
            } else if (cur.originalBbox && other.originalBbox) {
              cur.originalBbox = unionBBox(cur.originalBbox, other.originalBbox);
            }
            cur.expansionNotes.push(...other.expansionNotes);
            cur.ids.push(...other.ids);
            cur.reasons.push(...other.reasons);
            if (cur.kind !== other.kind) {
              if (cur.kind === "table" || other.kind === "table") {
                cur.kind = "table";
              } else if (cur.kind === "equation-candidate" || other.kind === "equation-candidate") {
                cur.kind = "equation-candidate";
              } else if (cur.kind === "uncertain") {
                cur.kind = other.kind;
              } else if (other.kind !== "uncertain") {
                cur.kind = "mixed-visual";
              }
            }
            changed = true;
          }
        }
      }
      mergedActive.push(cur);
    }

    // Attach overlapping short labels and nearby captions to active visual regions
    const proposedRegions: ProposedVisualRegion[] = [];
    let rCounter = 0;

    for (const seed of mergedActive) {
      let regionBBox = seed.bbox;
      let nearbyCaption: string | undefined;

      // Include overlapping/internal short text blocks (e.g. diagram node labels, callout labels attached to arrows, pin labels A/B/Y)
      const includesVector = seed.kind === "vector-graphic" || seed.kind === "mixed-visual" || seed.kind === "table";
      for (const tb of p.input.nativeTextBlocks) {
        const textTrim = tb.text.trim();
        if (!textTrim) continue;
        const overlap = bboxOverlapRatioOfFirst(tb.bbox, seed.bbox);
        if (overlap >= 0.25 && textTrim.length <= 80) {
          regionBBox = unionBBox(regionBBox, tb.bbox);
        } else if (includesVector && overlap >= 0.04 && textTrim.length <= 55) {
          // Short callout text partially touched by a vector arrow/box should be included whole rather than sliced in half
          regionBBox = unionBBox(regionBBox, tb.bbox);
        } else if (
          textTrim.length <= 8 &&
          bboxesCloseOrOverlap(tb.bbox, seed.bbox, 0.025, 0.012)
        ) {
          // Very short diagram pin/axis label right next to graphic (e.g. "A", "B", "Y", "retry")
          regionBBox = unionBBox(regionBBox, tb.bbox);
        }
      }

      // Attach caption directly below or directly above (without grabbing an unrelated adjacent text column)
      for (const tb of p.input.nativeTextBlocks) {
        const textTrim = tb.text.trim();
        if (!textTrim || textTrim.length > 180) continue;
        const hOverlap = horizontalOverlapFraction(tb.bbox, regionBBox);
        if (hOverlap < 0.25) continue;
        const distBelow = tb.bbox.y0 - regionBBox.y1;
        const distAbove = regionBBox.y0 - tb.bbox.y1;
        const isCaptionText = CAPTION_REGEX.test(textTrim);
        if (isCaptionText && ((distBelow >= -0.005 && distBelow <= 0.045) || (distAbove >= -0.005 && distAbove <= 0.04))) {
          regionBBox = unionBBox(regionBBox, tb.bbox);
          nearbyCaption = textTrim;
          seed.reasons.push(`Attached nearby caption: "${textTrim.slice(0, 60)}"`);
          break;
        }
      }

      // Add small conservative padding so borders/labels/superscripts aren't clipped
      regionBBox = expandBBox(regionBBox, 0.01, 0.008);

      rCounter++;
      proposedRegions.push({
        id: `${docSlug}-p${String(pageNum).padStart(2, "0")}-r${String(rCounter).padStart(2, "0")}-${seed.kind}`,
        kind: seed.kind,
        bbox: regionBBox,
        originalBbox: seed.originalBbox,
        expansionNotes: seed.expansionNotes.length > 0 ? seed.expansionNotes : undefined,
        includedForVision: true,
        isDecorative: false,
        reasons: seed.reasons,
        sourceCandidateIds: seed.ids,
        nearbyCaption,
      });
    }

    // Record decorative regions too (excluded from vision, shown on annotated overlays!)
    for (const deco of decoSeeds) {
      rCounter++;
      proposedRegions.push({
        id: `${docSlug}-p${String(pageNum).padStart(2, "0")}-r${String(rCounter).padStart(2, "0")}-decorative`,
        kind: "decorative",
        bbox: deco.bbox,
        includedForVision: false,
        isDecorative: true,
        reasons: deco.reasons,
        sourceCandidateIds: deco.ids,
      });
    }

    const activeRegions = proposedRegions.filter((r) => r.includedForVision);
    const totalActiveRegionArea = activeRegions.reduce((acc, r) => acc + bboxArea(r.bbox), 0);

    // Check text corruption, unsupported visual operators, or heavy math-layout fragmentation -> native-plus-full-page
    const unsupportedOps = p.input.unsupportedVisualOperators ?? [];
    const severeTextCorruption =
      textQuality.corruptedCharCount >= 8 || textQuality.corruptedRatio >= 0.03;
    const heavyFragmentedMath =
      textQuality.mathSymbolCount >= 12 && textQuality.fragmentedShortBlocks >= 25;

    let pageRouting: PageRouting;

    if (unsupportedOps.length > 0) {
      const opSummary = unsupportedOps.map((o) => `${o.opName}(x${o.count})`).join(", ");
      pageRouting = textQuality.nonWsChars >= 20 ? "native-plus-full-page" : "full-page-vision";
      routingReasons.push(
        `Unsupported visual PDF operator(s) detected [${opSummary}]; escalating to ${pageRouting} so unlocated visual content is not missed.`
      );
      limitations.push(
        `Page contains visual PDF operator(s) not geometrically localized by the lightweight detector: ${opSummary}.`
      );
    } else if (severeTextCorruption) {
      pageRouting = "native-plus-full-page";
      routingReasons.push(
        `Detected corrupted/PUA glyphs in native text (${textQuality.corruptedCharCount} chars, ${(textQuality.corruptedRatio * 100).toFixed(1)}%); full-page visual fallback recommended.`
      );
      limitations.push("Native text contains Private Use Area or replacement characters indicating missing/broken ToUnicode font maps.");
    } else if (hasFullPageImage) {
      pageRouting = "native-plus-full-page";
      routingReasons.push(
        `Page contains both native text (${textQuality.nonWsChars} chars) and full-page raster image coverage; recommending native-plus-full-page.`
      );
    } else if (totalActiveRegionArea >= 0.68 || activeRegions.length >= 10) {
      pageRouting = "native-plus-full-page";
      routingReasons.push(
        `Visual regions cover ${(totalActiveRegionArea * 100).toFixed(1)}% of page across ${activeRegions.length} regions; full-page fallback avoids fragmented context.`
      );
    } else if (heavyFragmentedMath && activeRegions.length === 0) {
      pageRouting = "native-plus-full-page";
      routingReasons.push(
        `High density of math symbols (${textQuality.mathSymbolCount}) with fragmented single-glyph text runs (${textQuality.fragmentedShortBlocks} short blocks) and no isolated bounding boxes; escalating to native-plus-full-page to preserve 2D equation structure.`
      );
      limitations.push("Native text stream flattens 2D mathematical notation (fractions, matrices, limits, exponents).");
    } else if (activeRegions.length > 0) {
      pageRouting = "native-plus-regions";
      const kinds = [...new Set(activeRegions.map((r) => r.kind))].join(", ");
      routingReasons.push(
        `Native text available (${textQuality.nonWsChars} chars) alongside ${activeRegions.length} meaningful visual region(s) [${kinds}].`
      );
      if (heavyFragmentedMath) {
        limitations.push(
          `Page also has dense inline/display math symbols (${textQuality.mathSymbolCount}); inspect whether unboxed equations need full-page fallback.`
        );
      }
    } else {
      pageRouting = "native-only";
      routingReasons.push(
        `Clean native text (${textQuality.nonWsChars} chars) with zero non-decorative visual candidates${decoSeeds.length > 0 ? ` (${decoSeeds.length} decorative candidate(s) suppressed)` : ""}.`
      );
    }

    return {
      pageNumber: pageNum,
      embeddedImageCandidates: p.images,
      vectorDrawingCandidates: p.vectorCandidates,
      tableCandidates: p.tables,
      proposedVisualRegions: proposedRegions,
      pageRouting,
      routingReasons,
      limitations,
    };
  });
}
