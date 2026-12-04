import type { NormalizedBBox } from "./schema.js";

export type Matrix6 = [number, number, number, number, number, number];

export const IDENTITY_MATRIX: Matrix6 = [1, 0, 0, 1, 0, 0];

/** Multiply affine matrices A * B where point p maps as A(B(p)). */
export function multiplyMatrix(m1: Matrix6, m2: Matrix6): Matrix6 {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function applyMatrix(m: Matrix6, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

export function transformRect(
  m: Matrix6,
  x0: number,
  y0: number,
  x1: number,
  y1: number
): [number, number, number, number] {
  const p0 = applyMatrix(m, x0, y0);
  const p1 = applyMatrix(m, x1, y0);
  const p2 = applyMatrix(m, x1, y1);
  const p3 = applyMatrix(m, x0, y1);
  const minX = Math.min(p0[0], p1[0], p2[0], p3[0]);
  const minY = Math.min(p0[1], p1[1], p2[1], p3[1]);
  const maxX = Math.max(p0[0], p1[0], p2[0], p3[0]);
  const maxY = Math.max(p0[1], p1[1], p2[1], p3[1]);
  return [minX, minY, maxX, maxY];
}

export function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

export function normalizeRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  pageW: number,
  pageH: number
): NormalizedBBox | null {
  if (pageW <= 0 || pageH <= 0) return null;
  const nx0 = clamp01(Math.min(x0, x1) / pageW);
  const ny0 = clamp01(Math.min(y0, y1) / pageH);
  const nx1 = clamp01(Math.max(x0, x1) / pageW);
  const ny1 = clamp01(Math.max(y0, y1) / pageH);
  // Check whether original box actually intersected the visible [0..pageW, 0..pageH] page
  const rawMinX = Math.min(x0, x1);
  const rawMaxX = Math.max(x0, x1);
  const rawMinY = Math.min(y0, y1);
  const rawMaxY = Math.max(y0, y1);
  if (rawMaxX <= 0 || rawMinX >= pageW || rawMaxY <= 0 || rawMinY >= pageH) {
    return null;
  }
  return {
    x0: round4(nx0),
    y0: round4(ny0),
    x1: round4(nx1),
    y1: round4(ny1),
  };
}

export function bboxWidth(b: NormalizedBBox): number {
  return Math.max(0, b.x1 - b.x0);
}

export function bboxHeight(b: NormalizedBBox): number {
  return Math.max(0, b.y1 - b.y0);
}

export function bboxArea(b: NormalizedBBox): number {
  return bboxWidth(b) * bboxHeight(b);
}

export function unionBBox(a: NormalizedBBox, b: NormalizedBBox): NormalizedBBox {
  return {
    x0: round4(Math.min(a.x0, b.x0)),
    y0: round4(Math.min(a.y0, b.y0)),
    x1: round4(Math.max(a.x1, b.x1)),
    y1: round4(Math.max(a.y1, b.y1)),
  };
}

export function intersectBBox(a: NormalizedBBox, b: NormalizedBBox): NormalizedBBox | null {
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0: round4(x0), y0: round4(y0), x1: round4(x1), y1: round4(y1) };
}

export function bboxIoU(a: NormalizedBBox, b: NormalizedBBox): number {
  const inter = intersectBBox(a, b);
  if (!inter) return 0;
  const ia = bboxArea(inter);
  const ua = bboxArea(a) + bboxArea(b) - ia;
  return ua > 0 ? ia / ua : 0;
}

export function bboxOverlapRatioOfFirst(a: NormalizedBBox, b: NormalizedBBox): number {
  const inter = intersectBBox(a, b);
  if (!inter) return 0;
  const areaA = bboxArea(a);
  return areaA > 0 ? bboxArea(inter) / areaA : 0;
}

export function bboxesCloseOrOverlap(
  a: NormalizedBBox,
  b: NormalizedBBox,
  gapX: number,
  gapY: number
): boolean {
  return (
    a.x0 - gapX <= b.x1 &&
    a.x1 + gapX >= b.x0 &&
    a.y0 - gapY <= b.y1 &&
    a.y1 + gapY >= b.y0
  );
}

export function expandBBox(b: NormalizedBBox, padX: number, padY: number): NormalizedBBox {
  return {
    x0: round4(clamp01(b.x0 - padX)),
    y0: round4(clamp01(b.y0 - padY)),
    x1: round4(clamp01(b.x1 + padX)),
    y1: round4(clamp01(b.y1 + padY)),
  };
}

export function horizontalOverlapFraction(a: NormalizedBBox, b: NormalizedBBox): number {
  const overlap = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const minW = Math.min(bboxWidth(a), bboxWidth(b));
  return minW > 0 ? overlap / minW : 0;
}
