import type { NativeTextBlock } from "../schema.js";
import type {
  NormalizationDecision,
  VisualExtractionPayloadV2,
} from "./schema.js";

/**
 * Conservative comparison normalization ONLY — NEVER mutates the stored original text.
 * - Collapses horizontal/vertical whitespace runs into single spaces and trims.
 * - Normalizes curly quotes and en/em dashes for exact-equality comparison only.
 * - Preserves case, mathematical operators/symbols, numeric precision (e.g. "20.0" !== "20"),
 *   and deliberate spelling errors/typos.
 */
export function normalizeForConservativeComparison(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const MATH_SIGNAL_REGEX = /[=^_\\∫∑∏√±×÷≤≥≠≈≡∞∂∇α-ωΑ-Ω²³]|(?:\b(?:sin|cos|tan|log|ln|Re|Im|dx|dy)\b)/;

function isLikelyMathematicalLine(text: string): boolean {
  return MATH_SIGNAL_REGEX.test(text);
}

function isShortVisualLabelOrToken(norm: string): boolean {
  const words = norm.split(" ").filter(Boolean);
  return norm.length < 15 || words.length <= 2;
}

export interface NativeOverlapAudit {
  overlappingLineCount: number;
  genuinelyNewLineCount: number;
  overlappingLines: string[];
  genuinelyNewLines: string[];
}

/**
 * Accurately counts how many lines in AI `newlyRecoveredText` actually overlap
 * same-page native text blocks (fixes EXP-06's simplistic newlyRecoveredText.length bug).
 */
export function countTrueNativeTextOverlap(
  recoveredLines: string[],
  pageNativeBlocks: NativeTextBlock[]
): NativeOverlapAudit {
  const nativeExactSet = new Set<string>();
  const joinedNativeNorm = normalizeForConservativeComparison(
    pageNativeBlocks.map((b) => b.text).join("\n")
  );
  for (const b of pageNativeBlocks) {
    const n = normalizeForConservativeComparison(b.text);
    if (n.length > 0) nativeExactSet.add(n);
  }

  const overlappingLines: string[] = [];
  const genuinelyNewLines: string[] = [];

  for (const rawLine of recoveredLines) {
    const norm = normalizeForConservativeComparison(rawLine);
    if (!norm) continue;
    // Exact native block match OR full multi-word caption/sentence (>=4 words) appearing verbatim in same-page native stream
    const exactMatch = nativeExactSet.has(norm);
    const verbatimMultiWordSpan =
      !exactMatch &&
      norm.split(" ").length >= 4 &&
      norm.length >= 20 &&
      joinedNativeNorm.includes(norm);

    if (exactMatch || verbatimMultiWordSpan) {
      overlappingLines.push(rawLine);
    } else {
      genuinelyNewLines.push(rawLine);
    }
  }

  return {
    overlappingLineCount: overlappingLines.length,
    genuinelyNewLineCount: genuinelyNewLines.length,
    overlappingLines,
    genuinelyNewLines,
  };
}

export interface DeduplicationOutput {
  retainedLines: string[];
  deduplicatedLines: string[];
  decisions: NormalizationDecision[];
}

/**
 * Conservative, per-page-scoped application-side deduplication between same-page native PDF text
 * and AI-recovered visual text.
 *
 * Guarantees:
 * - Never modifies original native text blocks.
 * - Never deduplicates globally across different pages.
 * - Never strips mathematical notation, numeric precision, or short labels participating
 *   in meaningful visual components/relationships merely because a word appears in native prose.
 * - Retains uncertain/partial overlaps with explicit diagnostic decision logs.
 */
export function deduplicatePageVisualTextConservatively(params: {
  physicalPageNumber: number;
  regionId: string;
  payload: VisualExtractionPayloadV2;
  pageNativeBlocks: NativeTextBlock[];
}): DeduplicationOutput {
  const { physicalPageNumber, regionId, payload, pageNativeBlocks } = params;

  const nativeByNorm = new Map<string, string>();
  for (const nb of pageNativeBlocks) {
    const norm = normalizeForConservativeComparison(nb.text);
    if (norm && !nativeByNorm.has(norm)) {
      nativeByNorm.set(norm, nb.id);
    }
  }
  const joinedNativeNorm = normalizeForConservativeComparison(
    pageNativeBlocks.map((b) => b.text).join(" ")
  );

  // Collect labels participating in meaningful visual relationships/components or table captions
  const componentAndRelationLabels = new Set<string>();
  for (const c of payload.observableComponents) {
    if (c.componentType.toLowerCase() === "caption") continue;
    const n = normalizeForConservativeComparison(c.label);
    if (n) componentAndRelationLabels.add(n);
  }
  for (const rel of payload.observableRelationships) {
    if (rel.label) {
      const n = normalizeForConservativeComparison(rel.label);
      if (n) componentAndRelationLabels.add(n);
    }
  }

  const tableCaptions = new Set<string>();
  for (const t of payload.tables) {
    if (t.caption) {
      const n = normalizeForConservativeComparison(t.caption);
      if (n) tableCaptions.add(n);
    }
  }

  const retainedLines: string[] = [];
  const deduplicatedLines: string[] = [];
  const decisions: NormalizationDecision[] = [];
  const seenRetainedNorm = new Set<string>();

  for (const rawLine of payload.newlyRecoveredText) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const norm = normalizeForConservativeComparison(trimmed);

    // 1. Always preserve mathematical notation (unless exact same math block already retained inside same region)
    if (isLikelyMathematicalLine(trimmed)) {
      const matchedId = nativeByNorm.get(norm) ?? null;
      if (!seenRetainedNorm.has(norm)) {
        seenRetainedNorm.add(norm);
        retainedLines.push(trimmed);
      }
      decisions.push({
        physicalPageNumber,
        regionId,
        candidateText: trimmed,
        action: "retained",
        reason: "retained-mathematical-expression",
        matchedNativeBlockId: matchedId,
      });
      continue;
    }

    const exactNativeId = nativeByNorm.get(norm) ?? null;
    const inVisualComponentOrRel = componentAndRelationLabels.has(norm);
    const inTableCaption = tableCaptions.has(norm);

    // 2. Redundant caption already present in BOTH native text AND structured table caption
    if (exactNativeId && inTableCaption) {
      deduplicatedLines.push(trimmed);
      decisions.push({
        physicalPageNumber,
        regionId,
        candidateText: trimmed,
        action: "deduplicated",
        reason: "redundant-caption-duplicate",
        matchedNativeBlockId: exactNativeId,
      });
      continue;
    }

    // 3. Labels participating in a meaningful visual component/relationship (e.g., flowchart node labels,
    //    force vector labels 'N'/'mg', 'retry') or short tokens appearing inside a native paragraph:
    //    NEVER strip simply because the word appears inside a native sentence!
    if (inVisualComponentOrRel && !exactNativeId) {
      if (!seenRetainedNorm.has(norm)) {
        seenRetainedNorm.add(norm);
        retainedLines.push(trimmed);
      }
      decisions.push({
        physicalPageNumber,
        regionId,
        candidateText: trimmed,
        action: "retained",
        reason: "retained-visual-label-or-short-token",
        matchedNativeBlockId: null,
      });
      continue;
    }

    // 4. Exact standalone native text block match on the SAME page:
    //    - If it is a short token/visual label participating in a relationship (e.g. "retry" or node box text),
    //      still keep it in structured observableComponents/observableRelationships; only deduplicate from flat
    //      newlyRecoveredText when it matches a standalone native block verbatim AND is >= 4 words OR not a short label.
    if (exactNativeId) {
      if (inVisualComponentOrRel && isShortVisualLabelOrToken(norm)) {
        if (!seenRetainedNorm.has(norm)) {
          seenRetainedNorm.add(norm);
          retainedLines.push(trimmed);
        }
        decisions.push({
          physicalPageNumber,
          regionId,
          candidateText: trimmed,
          action: "retained",
          reason: "retained-visual-label-or-short-token",
          matchedNativeBlockId: exactNativeId,
        });
      } else {
        deduplicatedLines.push(trimmed);
        decisions.push({
          physicalPageNumber,
          regionId,
          candidateText: trimmed,
          action: "deduplicated",
          reason: "exact-native-line-duplicate",
          matchedNativeBlockId: exactNativeId,
        });
      }
      continue;
    }

    // 5. Partial / substring overlap inside a longer native paragraph -> DO NOT remove!
    //    If it's a short token or uncertain substring match, retain conservatively with attribution.
    if (joinedNativeNorm.includes(norm)) {
      if (!seenRetainedNorm.has(norm)) {
        seenRetainedNorm.add(norm);
        retainedLines.push(trimmed);
      }
      decisions.push({
        physicalPageNumber,
        regionId,
        candidateText: trimmed,
        action: "retained",
        reason: isShortVisualLabelOrToken(norm)
          ? "retained-visual-label-or-short-token"
          : "retained-uncertain-overlap",
        matchedNativeBlockId: null,
      });
      continue;
    }

    // 6. Distinct visual text not found in native text
    if (!seenRetainedNorm.has(norm)) {
      seenRetainedNorm.add(norm);
      retainedLines.push(trimmed);
    }
    decisions.push({
      physicalPageNumber,
      regionId,
      candidateText: trimmed,
      action: "retained",
      reason: "retained-distinct-visual-text",
      matchedNativeBlockId: null,
    });
  }

  return { retainedLines, deduplicatedLines, decisions };
}
