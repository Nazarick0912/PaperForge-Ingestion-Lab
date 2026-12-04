export interface NormalizedBBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RawBBox {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  space: string;
}

export interface PageDimensions {
  displayedWidthPt: number;
  displayedHeightPt: number;
  mediaBox: [number, number, number, number];
  cropBox: [number, number, number, number];
  coordinateSystem: "normalized-top-left-displayed";
  nativeCoordinateSystem: string;
}

export interface NativeTextBlock {
  id: string;
  text: string;
  bbox: NormalizedBBox;
  rawBbox?: RawBBox;
  fontSizePt?: number;
  fontName?: string;
  lineCount?: number;
}

export interface EmbeddedImageCandidate {
  id: string;
  bbox: NormalizedBBox;
  rawBbox?: RawBBox;
  pixelWidth?: number;
  pixelHeight?: number;
  nativeDpiX?: number;
  nativeDpiY?: number;
  effectiveNativeDpi?: number;
  lowResolutionWarning?: string;
  contentHash?: string;
  objectKey?: string;
  isFullPageCandidate: boolean;
  isDecorativeCandidate: boolean;
  notes?: string[];
}

export interface VectorDrawingCandidate {
  id: string;
  bbox: NormalizedBBox;
  rawBbox?: RawBBox;
  primitiveCount: number;
  hasStroke: boolean;
  hasFill: boolean;
  hasCurves: boolean;
  isGridLike: boolean;
  isDecorativeCandidate: boolean;
  notes?: string[];
}

export interface TableCandidate {
  id: string;
  bbox: NormalizedBBox;
  rawBbox?: RawBBox;
  rowCount?: number;
  colCount?: number;
  source: "vector-grid-heuristic" | "pymupdf-find-tables" | "docling-tableformer";
  extractedCells?: string[][];
  confidenceNote?: string;
}

export type VisualRegionKind =
  | "embedded-image"
  | "vector-graphic"
  | "table"
  | "mixed-visual"
  | "equation-candidate"
  | "decorative"
  | "uncertain"
  | "full-page";

export interface CropArtifactRef {
  regionId: string;
  sourceDocument: string;
  pageNumber: number;
  normalizedBbox: NormalizedBBox;
  relativePath: string;
  pixelWidth: number;
  pixelHeight: number;
  dpi: number;
  nativeSourceDpi?: number;
  upscaledFromNative?: boolean;
}

export interface ProposedVisualRegion {
  id: string;
  kind: VisualRegionKind;
  bbox: NormalizedBBox;
  originalBbox?: NormalizedBBox;
  expansionNotes?: string[];
  includedForVision: boolean;
  isDecorative: boolean;
  reasons: string[];
  sourceCandidateIds: string[];
  nearbyCaption?: string;
  crop?: CropArtifactRef;
}

export type PageRouting =
  | "native-only"
  | "native-plus-regions"
  | "native-plus-full-page"
  | "full-page-vision"
  | "blank-page"
  | "failed";

export interface PageArtifacts {
  referenceImagePath?: string;
  annotatedImagePath?: string;
  fullPageFallbackPath?: string;
  referenceImageWidth?: number;
  referenceImageHeight?: number;
  fullPageFallbackWidth?: number;
  fullPageFallbackHeight?: number;
  fullPageFallbackDpi?: number;
  fullPageNativeSourceDpi?: number;
}

export interface UnsupportedVisualOperatorRecord {
  opCode: number;
  opName: string;
  count: number;
}

export interface PageExtractionResult {
  pageNumber: number;
  dimensions: PageDimensions;
  rotation: number;
  processingDurationMs: number;
  extractedNativeText: string;
  nativeTextCharCount: number;
  nativeTextBlocks: NativeTextBlock[];
  embeddedImageCandidates: EmbeddedImageCandidate[];
  vectorDrawingCandidates: VectorDrawingCandidate[];
  tableCandidates: TableCandidate[];
  proposedVisualRegions: ProposedVisualRegion[];
  unsupportedVisualOperators?: UnsupportedVisualOperatorRecord[];
  pageRouting: PageRouting;
  routingReasons: string[];
  limitations: string[];
  artifacts: PageArtifacts;
}

export interface DocumentExtractionResult {
  schemaVersion: "exp05-v1";
  filename: string;
  filePath: string;
  fileSizeBytes: number;
  fileHashSha256: string;
  parserName: string;
  parserVersion: string;
  runtimeInfo: string;
  physicalPageCount: number;
  processingDurationMs: number;
  renderDpi: number;
  maxRenderPixels: number;
  peakRssMb?: number;
  extractionWarnings: string[];
  pages: PageExtractionResult[];
}

export interface ExpectedVisualRegion {
  id: string;
  kind: VisualRegionKind;
  bbox: NormalizedBBox;
  description: string;
  mustDetect: boolean;
}

export interface SyntheticPageExpectation {
  pageNumber: number;
  scenario: string;
  expectedRouting: PageRouting;
  acceptableRoutings?: PageRouting[];
  expectedTextSubstrings: string[];
  expectedRegions: ExpectedVisualRegion[];
  decorativeRegions: ExpectedVisualRegion[];
  rotation: number;
  displayedWidthPt: number;
  displayedHeightPt: number;
}

export interface SyntheticFixtureGroundTruth {
  filename: string;
  fileHashSha256: string;
  pageCount: number;
  pages: SyntheticPageExpectation[];
}
