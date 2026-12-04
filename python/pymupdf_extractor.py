from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import platform
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pymupdf
import psutil
from PIL import Image, ImageDraw, ImageFont

CAPTION_RE = re.compile(
    r"^\s*(fig(ure)?|table|tbl|diagram|chart|graph|exhibit|plate|scheme|map|image|photo|illustration)\s*[\dA-Za-z.:-]",
    re.IGNORECASE,
)
MATH_SYM_RE = re.compile(r"[∫∑∏√±×÷≤≥≠≈≡∞∂∇α-ωΑ-Ω→←↔⇒⇔∈∉⊂⊃∪∩∀∃°∠⊥∥]")

DEFAULT_RENDER_DPI = 150
DEFAULT_MAX_RENDER_PIXELS = 16_000_000
DEFAULT_MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024


def get_peak_rss_mb() -> float:
    mem = psutil.Process().memory_info()
    peak = getattr(mem, "peak_wset", None) or mem.rss
    return round(peak / (1024 * 1024), 2)


def slugify(filename: str) -> str:
    stem = Path(filename).stem.lower()
    return re.sub(r"[^a-z0-9]+", "-", stem).strip("-")


def clamp01(v: float) -> float:
    return max(0.0, min(1.0, float(v)))


def round4(v: float) -> float:
    return round(float(v), 4)


def normalize_rect(
    x0: float, y0: float, x1: float, y1: float, page: pymupdf.Page
) -> dict[str, float] | None:
    rect = page.rect
    r = pymupdf.Rect(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
    if page.rotation % 360 != 0:
        r = r * page.rotation_matrix
    pw = rect.width
    ph = rect.height
    if pw <= 0 or ph <= 0:
        return None
    rx0, rx1 = min(r.x0, r.x1) - rect.x0, max(r.x0, r.x1) - rect.x0
    ry0, ry1 = min(r.y0, r.y1) - rect.y0, max(r.y0, r.y1) - rect.y0
    if rx1 <= 0 or rx0 >= pw or ry1 <= 0 or ry0 >= ph:
        return None
    return {
        "x0": round4(clamp01(rx0 / pw)),
        "y0": round4(clamp01(ry0 / ph)),
        "x1": round4(clamp01(rx1 / pw)),
        "y1": round4(clamp01(ry1 / ph)),
    }


def bw(b: dict[str, float]) -> float:
    return max(0.0, b["x1"] - b["x0"])


def bh(b: dict[str, float]) -> float:
    return max(0.0, b["y1"] - b["y0"])


def barea(b: dict[str, float]) -> float:
    return bw(b) * bh(b)


def union_bbox(a: dict[str, float], b: dict[str, float]) -> dict[str, float]:
    return {
        "x0": round4(min(a["x0"], b["x0"])),
        "y0": round4(min(a["y0"], b["y0"])),
        "x1": round4(max(a["x1"], b["x1"])),
        "y1": round4(max(a["y1"], b["y1"])),
    }


def overlap_ratio_first(a: dict[str, float], b: dict[str, float]) -> float:
    ix0, iy0 = max(a["x0"], b["x0"]), max(a["y0"], b["y0"])
    ix1, iy1 = min(a["x1"], b["x1"]), min(a["y1"], b["y1"])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    area_a = barea(a)
    return ((ix1 - ix0) * (iy1 - iy0)) / area_a if area_a > 0 else 0.0


def close_or_overlap(a: dict[str, float], b: dict[str, float], gx: float, gy: float) -> bool:
    return (
        a["x0"] - gx <= b["x1"]
        and a["x1"] + gx >= b["x0"]
        and a["y0"] - gy <= b["y1"]
        and a["y1"] + gy >= b["y0"]
    )


def horiz_overlap_frac(a: dict[str, float], b: dict[str, float]) -> float:
    ov = max(0.0, min(a["x1"], b["x1"]) - max(a["x0"], b["x0"]))
    mw = min(bw(a), bw(b))
    return ov / mw if mw > 0 else 0.0


def expand_bbox(b: dict[str, float], px: float, py: float) -> dict[str, float]:
    return {
        "x0": round4(clamp01(b["x0"] - px)),
        "y0": round4(clamp01(b["y0"] - py)),
        "x1": round4(clamp01(b["x1"] + px)),
        "y1": round4(clamp01(b["y1"] + py)),
    }


def quantize_sig(b: dict[str, float], kind: str) -> str:
    q = lambda v: round(v * 50)
    return f"{kind}:{q(b['x0'])},{q(b['y0'])},{q(b['x1'])},{q(b['y1'])}"


def is_near_edge(b: dict[str, float]) -> bool:
    return b["y1"] <= 0.14 or b["y0"] >= 0.86 or b["x1"] <= 0.12 or b["x0"] >= 0.88


def is_thin_rule(b: dict[str, float]) -> bool:
    w, h = bw(b), bh(b)
    return (h <= 0.005 and w >= 0.03) or (w <= 0.005 and h >= 0.03)


def is_h_rule(b: dict[str, float]) -> bool:
    return bh(b) <= 0.007 and bw(b) >= 0.04


def is_v_rule(b: dict[str, float]) -> bool:
    return bw(b) <= 0.007 and bh(b) >= 0.025


def count_distinct(vals: list[float], tol: float) -> int:
    if not vals:
        return 0
    s = sorted(vals)
    c = 1
    last = s[0]
    for v in s[1:]:
        if v - last > tol:
            c += 1
            last = v
    return c


def is_near_white(color: Any) -> bool:
    if color is None:
        return False
    if isinstance(color, (list, tuple)):
        if len(color) == 1:
            return float(color[0]) >= 0.96
        if len(color) >= 3:
            return all(float(ch) >= 0.96 for ch in color[:3])
    return False


@dataclass
class RawPrimitive:
    bbox: dict[str, float]
    has_stroke: bool
    has_fill: bool
    has_curves: bool
    is_white_fill_only: bool
    segment_count: int


def cluster_vectors(
    page_num: int, primitives: list[RawPrimitive], text_blocks: list[dict[str, Any]]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    filtered = [
        p
        for p in primitives
        if not (p.is_white_fill_only and not p.has_stroke and barea(p.bbox) > 0.6)
        and not (bw(p.bbox) < 0.002 and bh(p.bbox) < 0.002)
    ]
    if not filtered:
        return [], []

    n = len(filtered)
    parent = list(range(n))

    def find(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def unite(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    def is_border_frame(p: RawPrimitive) -> bool:
        return bw(p.bbox) > 0.85 and bh(p.bbox) > 0.85 and p.has_stroke and not p.has_fill

    for i in range(n):
        pi = filtered[i]
        if is_border_frame(pi):
            continue
        for j in range(i + 1, n):
            pj = filtered[j]
            if is_border_frame(pj):
                continue
            if close_or_overlap(pi.bbox, pj.bbox, 0.02, 0.018):
                unite(i, j)

    # Booktabs horizontal rules grouping
    for i in range(n):
        pi = filtered[i]
        if not (is_h_rule(pi.bbox) and bw(pi.bbox) >= 0.25):
            continue
        for j in range(i + 1, n):
            pj = filtered[j]
            if not (is_h_rule(pj.bbox) and bw(pj.bbox) >= 0.25):
                continue
            hov = horiz_overlap_frac(pi.bbox, pj.bbox)
            yd = abs((pi.bbox["y0"] + pi.bbox["y1"]) / 2 - (pj.bbox["y0"] + pj.bbox["y1"]) / 2)
            if hov >= 0.8 and yd <= 0.14:
                unite(i, j)

    groups: dict[int, list[RawPrimitive]] = {}
    for i in range(n):
        groups.setdefault(find(i), []).append(filtered[i])

    vector_candidates: list[dict[str, Any]] = []
    heuristic_tables: list[dict[str, Any]] = []
    v_idx = 0
    t_idx = 0

    for prims in groups.values():
        bbox = dict(prims[0].bbox)
        has_stroke = False
        has_fill = False
        has_curves = False
        white_only = 0
        h_y: list[float] = []
        v_x: list[float] = []
        rect_like = 0

        for p in prims:
            bbox = union_bbox(bbox, p.bbox)
            has_stroke = has_stroke or p.has_stroke
            has_fill = has_fill or p.has_fill
            has_curves = has_curves or p.has_curves
            if p.is_white_fill_only and not p.has_stroke:
                white_only += 1
            if is_h_rule(p.bbox):
                h_y.append((p.bbox["y0"] + p.bbox["y1"]) / 2)
            elif is_v_rule(p.bbox):
                v_x.append((p.bbox["x0"] + p.bbox["x1"]) / 2)
            elif not p.has_curves and bw(p.bbox) >= 0.03 and bh(p.bbox) >= 0.012:
                rect_like += 1
                h_y.extend([p.bbox["y0"], p.bbox["y1"]])
                v_x.extend([p.bbox["x0"], p.bbox["x1"]])

        if white_only == len(prims):
            continue

        w, h, area = bw(bbox), bh(bbox), barea(bbox)
        notes: list[str] = []

        if len(prims) <= 2 and w > 0.85 and h > 0.85 and has_stroke and not has_fill:
            continue

        single_thin = len(prims) <= 2 and is_thin_rule(bbox)
        is_frac = False
        if single_thin and h <= 0.007 and 0.015 <= w <= 0.4:
            nums = [
                tb
                for tb in text_blocks
                if len(tb["text"].strip()) <= 35
                and bw(tb["bbox"]) <= max(w * 1.45, 0.12)
                and tb["bbox"]["y1"] <= bbox["y0"] + 0.006
                and bbox["y0"] - tb["bbox"]["y1"] <= 0.025
                and horiz_overlap_frac(tb["bbox"], bbox) >= 0.35
            ]
            dens = [
                tb
                for tb in text_blocks
                if len(tb["text"].strip()) <= 35
                and bw(tb["bbox"]) <= max(w * 1.45, 0.12)
                and tb["bbox"]["y0"] >= bbox["y1"] - 0.004
                and tb["bbox"]["y0"] - bbox["y1"] <= 0.025
                and horiz_overlap_frac(tb["bbox"], bbox) >= 0.35
            ]
            if nums and dens:
                underline_ov = any(
                    tb["bbox"]["y1"] > bbox["y0"] + 0.001
                    and abs(bw(tb["bbox"]) - w) < 0.03
                    and len(tb["text"].strip().split()) >= 2
                    for tb in nums
                )
                if not underline_ov:
                    is_frac = True
                    notes.append("fraction-bar-with-stacked-text")

        if single_thin and not is_frac:
            continue

        distinct_h = count_distinct(h_y, 0.008)
        distinct_v = count_distinct(v_x, 0.008)
        ov_text = [tb for tb in text_blocks if overlap_ratio_first(tb["bbox"], bbox) >= 0.3]

        if distinct_h >= 3 and distinct_v == 0 and not has_curves and not has_fill and len(ov_text) <= 1:
            v_idx += 1
            vector_candidates.append(
                {
                    "id": f"p{page_num}-vec-{v_idx}",
                    "bbox": bbox,
                    "primitiveCount": len(prims),
                    "hasStroke": has_stroke,
                    "hasFill": has_fill,
                    "hasCurves": has_curves,
                    "isGridLike": False,
                    "isDecorativeCandidate": True,
                    "notes": ["blank-answer-lines-candidate"],
                }
            )
            continue

        is_grid = False
        if distinct_h >= 3 and distinct_v >= 3 and len(ov_text) >= 4 and w >= 0.2 and h >= 0.06:
            tx = count_distinct([t["bbox"]["x0"] for t in ov_text], 0.04)
            ty = count_distinct([(t["bbox"]["y0"] + t["bbox"]["y1"]) / 2 for t in ov_text], 0.015)
            if tx >= 2 and ty >= 2:
                is_grid = True
                notes.append(f"ruled-grid(hLevels={distinct_h},vLevels={distinct_v},textCols={tx},textRows={ty})")
        elif distinct_h >= 3 and w >= 0.3 and h >= 0.06 and len(ov_text) >= 6 and not has_curves:
            tx = count_distinct([t["bbox"]["x0"] for t in ov_text], 0.04)
            ty = count_distinct([(t["bbox"]["y0"] + t["bbox"]["y1"]) / 2 for t in ov_text], 0.015)
            if tx >= 2 and ty >= 3:
                is_grid = True
                notes.append(f"horizontal-ruled-table(hLevels={distinct_h},textCols={tx},textRows={ty})")

        if len(prims) <= 2 and rect_like <= 2 and not has_curves and not is_grid and len(ov_text) >= 2 and area >= 0.02:
            notes.append("shaded-text-box-or-callout")

        if is_frac:
            eq_box = dict(bbox)
            for tb in text_blocks:
                if close_or_overlap(tb["bbox"], bbox, 0.03, 0.025):
                    eq_box = union_bbox(eq_box, tb["bbox"])
            bbox = eq_box

        v_idx += 1
        vec_item: dict[str, Any] = {
            "id": f"p{page_num}-vec-{v_idx}",
            "bbox": bbox,
            "primitiveCount": len(prims),
            "hasStroke": has_stroke,
            "hasFill": has_fill,
            "hasCurves": has_curves,
            "isGridLike": is_grid,
            "isDecorativeCandidate": False,
        }
        if notes:
            vec_item["notes"] = notes
        vector_candidates.append(vec_item)

        if is_grid:
            t_idx += 1
            heuristic_tables.append(
                {
                    "id": f"p{page_num}-htbl-{t_idx}",
                    "bbox": bbox,
                    "rowCount": max(1, distinct_h - 1),
                    "colCount": distinct_v - 1 if distinct_v >= 2 else None,
                    "source": "vector-grid-heuristic",
                    "confidenceNote": "; ".join(notes),
                }
            )

    return vector_candidates, heuristic_tables


def analyze_text_quality(text: str, blocks: list[dict[str, Any]]) -> dict[str, Any]:
    non_ws = re.sub(r"\s+", "", text)
    n = len(non_ws)
    corrupted = 0
    for ch in non_ws:
        cp = ord(ch)
        if cp == 0xFFFD or (0xE000 <= cp <= 0xF8FF) or (cp < 0x20 and cp not in (9, 10, 13)):
            corrupted += 1
    math_count = len(MATH_SYM_RE.findall(text))
    short_blocks = sum(1 for b in blocks if len(b["text"].strip()) <= 2)
    return {
        "nonWsChars": n,
        "corruptedCharCount": corrupted,
        "corruptedRatio": corrupted / n if n > 0 else 0.0,
        "mathSymbolCount": math_count,
        "fragmentedShortBlocks": short_blocks,
    }


def detect_document_regions(doc_slug: str, pages_staged: list[dict[str, Any]]) -> list[dict[str, Any]]:
    total_pages = len(pages_staged)

    per_page = []
    for sp in pages_staged:
        imgs = []
        for img in sp["embeddedImages"]:
            im = dict(img)
            im["isFullPageCandidate"] = barea(im["bbox"]) >= 0.72 or (
                bw(im["bbox"]) >= 0.85 and bh(im["bbox"]) >= 0.82
            )
            im["notes"] = list(im.get("notes", []))
            imgs.append(im)
        vecs, h_tables = cluster_vectors(sp["pageNumber"], sp["vectorPrimitives"], sp["nativeTextBlocks"])
        # Merge PyMuPDF native find_tables with non-overlapping heuristic tables
        tables = list(sp["nativeTables"])
        for ht in h_tables:
            if not any(overlap_ratio_first(ht["bbox"], nt["bbox"]) >= 0.6 for nt in tables):
                tables.append(ht)
        per_page.append({"input": sp, "images": imgs, "vecs": vecs, "tables": tables})

    # Cross-page repeated decorative detection
    if total_pages >= 3:
        sig_pages: dict[str, set[int]] = {}
        for p in per_page:
            pn = p["input"]["pageNumber"]
            for im in p["images"]:
                if not im["isFullPageCandidate"] and (barea(im["bbox"]) <= 0.08 or is_near_edge(im["bbox"])):
                    sig_pages.setdefault(quantize_sig(im["bbox"], "img"), set()).add(pn)
            for vc in p["vecs"]:
                if not vc["isGridLike"] and (barea(vc["bbox"]) <= 0.08 or is_near_edge(vc["bbox"])):
                    sig_pages.setdefault(quantize_sig(vc["bbox"], "vec"), set()).add(pn)

        threshold = max(3, int((total_pages * 0.45) + 0.9999))
        for p in per_page:
            for im in p["images"]:
                hits = len(sig_pages.get(quantize_sig(im["bbox"], "img"), set()))
                if hits >= threshold and (barea(im["bbox"]) <= 0.08 or is_near_edge(im["bbox"])):
                    im["isDecorativeCandidate"] = True
                    im["notes"].append(f"repeated-across-{hits}-of-{total_pages}-pages")
            for vc in p["vecs"]:
                hits = len(sig_pages.get(quantize_sig(vc["bbox"], "vec"), set()))
                if hits >= threshold and not vc["isGridLike"] and (barea(vc["bbox"]) <= 0.08 or is_near_edge(vc["bbox"])):
                    vc["isDecorativeCandidate"] = True
                    vc.setdefault("notes", []).append(f"repeated-across-{hits}-of-{total_pages}-pages")

    outputs = []
    for p in per_page:
        sp = p["input"]
        pn = sp["pageNumber"]
        tq = analyze_text_quality(sp["extractedNativeText"], sp["nativeTextBlocks"])
        reasons: list[str] = []
        limitations: list[str] = []

        non_deco_imgs = [im for im in p["images"] if not im["isDecorativeCandidate"]]
        non_deco_vecs = [vc for vc in p["vecs"] if not vc["isDecorativeCandidate"]]

        total_raster_area = 0.0
        raster_union = None
        for im in non_deco_imgs:
            total_raster_area += barea(im["bbox"])
            raster_union = im["bbox"] if raster_union is None else union_bbox(raster_union, im["bbox"])

        has_full_page_img = any(im["isFullPageCandidate"] for im in non_deco_imgs) or (
            total_raster_area >= 0.72 and raster_union is not None and barea(raster_union) >= 0.72
        )
        non_white = sp.get("nonWhitePixelFraction")

        if (
            tq["nonWsChars"] == 0
            and not non_deco_imgs
            and not non_deco_vecs
            and not p["tables"]
            and (non_white is None or non_white < 0.001)
        ):
            outputs.append(
                {
                    "embeddedImageCandidates": p["images"],
                    "vectorDrawingCandidates": p["vecs"],
                    "tableCandidates": p["tables"],
                    "proposedVisualRegions": [],
                    "pageRouting": "blank-page",
                    "routingReasons": ["Zero native text, zero visual candidates, and blank rendered page canvas."],
                    "limitations": [],
                }
            )
            continue

        if has_full_page_img and tq["nonWsChars"] < 50:
            outputs.append(
                {
                    "embeddedImageCandidates": p["images"],
                    "vectorDrawingCandidates": p["vecs"],
                    "tableCandidates": p["tables"],
                    "proposedVisualRegions": [
                        {
                            "id": f"{doc_slug}-p{pn:02d}-r01-fullpage",
                            "kind": "full-page",
                            "bbox": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0},
                            "includedForVision": True,
                            "isDecorative": False,
                            "reasons": ["Full-page raster scan / image-only page requires whole-page vision understanding."],
                            "sourceCandidateIds": [im["id"] for im in non_deco_imgs],
                        }
                    ],
                    "pageRouting": "full-page-vision",
                    "routingReasons": [
                        f"Full-page raster coverage (totalRasterArea={total_raster_area:.2f}) with negligible native text ({tq['nonWsChars']} non-whitespace chars)."
                    ],
                    "limitations": [],
                }
            )
            continue

        if tq["nonWsChars"] < 20 and non_white is not None and non_white >= 0.005:
            outputs.append(
                {
                    "embeddedImageCandidates": p["images"],
                    "vectorDrawingCandidates": p["vecs"],
                    "tableCandidates": p["tables"],
                    "proposedVisualRegions": [
                        {
                            "id": f"{doc_slug}-p{pn:02d}-r01-fullpage",
                            "kind": "full-page",
                            "bbox": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0},
                            "includedForVision": True,
                            "isDecorative": False,
                            "reasons": ["Visible non-text content without native text layer; escalating to full-page vision."],
                            "sourceCandidateIds": [im["id"] for im in non_deco_imgs] + [v["id"] for v in non_deco_vecs],
                        }
                    ],
                    "pageRouting": "full-page-vision",
                    "routingReasons": [
                        f"Negligible native text ({tq['nonWsChars']} chars) with visible ink ({non_white * 100:.2f}% non-white pixels)."
                    ],
                    "limitations": [],
                }
            )
            continue

        seeds: list[dict[str, Any]] = []
        for im in p["images"]:
            if im["isDecorativeCandidate"]:
                seeds.append(
                    {
                        "bbox": im["bbox"],
                        "kind": "decorative",
                        "ids": [im["id"]],
                        "reasons": im["notes"] or ["Marked as decorative image candidate"],
                        "isDecorative": True,
                    }
                )
            else:
                seeds.append(
                    {
                        "bbox": im["bbox"],
                        "kind": "full-page" if im["isFullPageCandidate"] else "embedded-image",
                        "ids": [im["id"]],
                        "reasons": [
                            f"Embedded raster image ({im.get('pixelWidth', '?')}x{im.get('pixelHeight', '?')} px, normArea={barea(im['bbox']):.3f})"
                        ],
                        "isDecorative": False,
                    }
                )

        for tbl in p["tables"]:
            seeds.append(
                {
                    "bbox": tbl["bbox"],
                    "kind": "table",
                    "ids": [tbl["id"]],
                    "reasons": [f"Table candidate via {tbl['source']}"],
                    "isDecorative": False,
                }
            )

        for vc in p["vecs"]:
            if any(overlap_ratio_first(vc["bbox"], t["bbox"]) >= 0.7 for t in p["tables"]):
                continue
            if vc["isDecorativeCandidate"]:
                seeds.append(
                    {
                        "bbox": vc["bbox"],
                        "kind": "decorative",
                        "ids": [vc["id"]],
                        "reasons": vc.get("notes", ["Marked as decorative vector candidate"]),
                        "isDecorative": True,
                    }
                )
                continue
            v_notes = vc.get("notes", [])
            is_callout = "shaded-text-box-or-callout" in v_notes
            is_frac = "fraction-bar-with-stacked-text" in v_notes
            kind = "equation-candidate" if is_frac else ("uncertain" if is_callout else "vector-graphic")
            seeds.append(
                {
                    "bbox": vc["bbox"],
                    "kind": kind,
                    "ids": [vc["id"]],
                    "reasons": [f"Clustered vector drawing ({vc['primitiveCount']} primitives, curves={vc['hasCurves']})"],
                    "isDecorative": False,
                }
            )

        active_seeds = [s for s in seeds if not s["isDecorative"]]
        deco_seeds = [s for s in seeds if s["isDecorative"]]

        merged: list[dict[str, Any]] = []
        used = [False] * len(active_seeds)
        for i in range(len(active_seeds)):
            if used[i]:
                continue
            used[i] = True
            cur = {
                "bbox": dict(active_seeds[i]["bbox"]),
                "kind": active_seeds[i]["kind"],
                "ids": list(active_seeds[i]["ids"]),
                "reasons": list(active_seeds[i]["reasons"]),
            }
            changed = True
            while changed:
                changed = False
                for j in range(len(active_seeds)):
                    if used[j]:
                        continue
                    other = active_seeds[j]
                    if close_or_overlap(cur["bbox"], other["bbox"], 0.015, 0.015):
                        used[j] = True
                        cur["bbox"] = union_bbox(cur["bbox"], other["bbox"])
                        cur["ids"].extend(other["ids"])
                        cur["reasons"].extend(other["reasons"])
                        if cur["kind"] != other["kind"]:
                            if "table" in (cur["kind"], other["kind"]):
                                cur["kind"] = "table"
                            elif "equation-candidate" in (cur["kind"], other["kind"]):
                                cur["kind"] = "equation-candidate"
                            elif cur["kind"] == "uncertain":
                                cur["kind"] = other["kind"]
                            elif other["kind"] != "uncertain":
                                cur["kind"] = "mixed-visual"
                        changed = True
            merged.append(cur)

        proposed: list[dict[str, Any]] = []
        r_idx = 0
        for seed in merged:
            rb = dict(seed["bbox"])
            caption = None
            includes_vec = seed["kind"] in ("vector-graphic", "mixed-visual", "table")
            for tb in sp["nativeTextBlocks"]:
                tt = tb["text"].strip()
                if not tt:
                    continue
                ov = overlap_ratio_first(tb["bbox"], seed["bbox"])
                if ov >= 0.25 and len(tt) <= 80:
                    rb = union_bbox(rb, tb["bbox"])
                elif includes_vec and ov >= 0.04 and len(tt) <= 55:
                    rb = union_bbox(rb, tb["bbox"])
                elif len(tt) <= 8 and close_or_overlap(tb["bbox"], seed["bbox"], 0.025, 0.012):
                    rb = union_bbox(rb, tb["bbox"])

            for tb in sp["nativeTextBlocks"]:
                tt = tb["text"].strip()
                if not tt or len(tt) > 180:
                    continue
                if horiz_overlap_frac(tb["bbox"], rb) < 0.25:
                    continue
                dist_below = tb["bbox"]["y0"] - rb["y1"]
                dist_above = rb["y0"] - tb["bbox"]["y1"]
                if CAPTION_RE.match(tt) and ((-0.005 <= dist_below <= 0.045) or (-0.005 <= dist_above <= 0.04)):
                    rb = union_bbox(rb, tb["bbox"])
                    caption = tt
                    seed["reasons"].append(f'Attached nearby caption: "{tt[:60]}"')
                    break

            rb = expand_bbox(rb, 0.01, 0.008)
            r_idx += 1
            reg = {
                "id": f"{doc_slug}-p{pn:02d}-r{r_idx:02d}-{seed['kind']}",
                "kind": seed["kind"],
                "bbox": rb,
                "includedForVision": True,
                "isDecorative": False,
                "reasons": seed["reasons"],
                "sourceCandidateIds": seed["ids"],
            }
            if caption:
                reg["nearbyCaption"] = caption
            proposed.append(reg)

        for deco in deco_seeds:
            r_idx += 1
            proposed.append(
                {
                    "id": f"{doc_slug}-p{pn:02d}-r{r_idx:02d}-decorative",
                    "kind": "decorative",
                    "bbox": deco["bbox"],
                    "includedForVision": False,
                    "isDecorative": True,
                    "reasons": deco["reasons"],
                    "sourceCandidateIds": deco["ids"],
                }
            )

        active_regs = [r for r in proposed if r["includedForVision"]]
        total_active_area = sum(barea(r["bbox"]) for r in active_regs)
        severe_corrupt = tq["corruptedCharCount"] >= 8 or tq["corruptedRatio"] >= 0.03
        heavy_math = tq["mathSymbolCount"] >= 12 and tq["fragmentedShortBlocks"] >= 25

        if severe_corrupt:
            route = "native-plus-full-page"
            reasons.append(f"Corrupted/PUA glyphs ({tq['corruptedCharCount']} chars); full-page fallback recommended.")
            limitations.append("Native text contains PUA/replacement glyphs.")
        elif has_full_page_img:
            route = "native-plus-full-page"
            reasons.append(f"Native text ({tq['nonWsChars']} chars) alongside full-page raster coverage.")
        elif total_active_area >= 0.68 or len(active_regs) >= 10:
            route = "native-plus-full-page"
            reasons.append(
                f"Visual regions cover {total_active_area * 100:.1f}% across {len(active_regs)} regions; full-page fallback avoids fragmentation."
            )
        elif heavy_math and not active_regs:
            route = "native-plus-full-page"
            reasons.append("Dense fragmented math symbols without isolated bounding boxes.")
        elif active_regs:
            route = "native-plus-regions"
            kinds = ", ".join(sorted({r["kind"] for r in active_regs}))
            reasons.append(f"Native text ({tq['nonWsChars']} chars) alongside {len(active_regs)} visual region(s) [{kinds}].")
        else:
            route = "native-only"
            reasons.append(
                f"Clean native text ({tq['nonWsChars']} chars) with zero non-decorative visual candidates"
                + (f" ({len(deco_seeds)} decorative suppressed)." if deco_seeds else ".")
            )

        outputs.append(
            {
                "embeddedImageCandidates": p["images"],
                "vectorDrawingCandidates": p["vecs"],
                "tableCandidates": p["tables"],
                "proposedVisualRegions": proposed,
                "pageRouting": route,
                "routingReasons": reasons,
                "limitations": limitations,
            }
        )

    return outputs


def compute_effective_scale(w_pt: float, h_pt: float, req_dpi: int, max_pixels: int) -> tuple[float, int, bool]:
    req_scale = req_dpi / 72.0
    pw = max(1, int(w_pt * req_scale + 0.9999))
    ph = max(1, int(h_pt * req_scale + 0.9999))
    if pw * ph <= max_pixels:
        return req_scale, req_dpi, False
    factor = (max_pixels / (pw * ph)) ** 0.5
    clamped_scale = max(0.01, req_scale * factor)
    return clamped_scale, max(1, int(round(clamped_scale * 72.0))), True


def compute_non_white_fraction(img: Image.Image) -> float:
    hist = img.convert("L").histogram()
    total = sum(hist)
    if total <= 0:
        return 0.0
    non_white = sum(hist[:245])
    return non_white / total


def draw_annotated(ref_img: Image.Image, page_res: dict[str, Any]) -> Image.Image:
    w, h = ref_img.size
    banner_h = 34
    out = Image.new("RGBA", (w, h + banner_h), (255, 255, 255, 255))
    out.paste(ref_img.convert("RGBA"), (0, banner_h))

    overlay = Image.new("RGBA", out.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    font = ImageFont.load_default()

    # Banner
    draw.rectangle([(0, 0), (w, banner_h)], fill=(15, 23, 42, 255))
    active_c = sum(1 for r in page_res["proposedVisualRegions"] if r["includedForVision"])
    deco_c = sum(1 for r in page_res["proposedVisualRegions"] if r["isDecorative"])
    banner_text = (
        f"PyMuPDF | Page {page_res['pageNumber']} | Route: {page_res['pageRouting']} | "
        f"Regions: {active_c} | Deco: {deco_c} | Text: {page_res['nativeTextCharCount']} ch"
    )
    draw.text((12, 10), banner_text, fill=(248, 250, 252, 255), font=font)

    # Native text blocks (blue)
    for tb in page_res["nativeTextBlocks"]:
        b = tb["bbox"]
        x0, y0 = int(b["x0"] * w), banner_h + int(b["y0"] * h)
        x1, y1 = max(x0 + 1, int(b["x1"] * w)), max(y0 + 1, banner_h + int(b["y1"] * h))
        draw.rectangle([(x0, y0), (x1, y1)], outline=(37, 99, 235, 145), width=1)

    for reg in page_res["proposedVisualRegions"]:
        b = reg["bbox"]
        x0, y0 = int(b["x0"] * w), banner_h + int(b["y0"] * h)
        x1, y1 = max(x0 + 2, int(b["x1"] * w)), max(y0 + 2, banner_h + int(b["y1"] * h))
        kind = reg["kind"]
        if kind == "table":
            stroke, fill, tag = (22, 163, 74, 255), (22, 163, 74, 30), "table"
        elif kind == "decorative" or reg["isDecorative"]:
            stroke, fill, tag = (147, 51, 234, 255), (147, 51, 234, 25), "DECO"
        elif kind == "uncertain":
            stroke, fill, tag = (217, 119, 6, 255), (217, 119, 6, 30), "UNCERTAIN"
        elif kind == "full-page":
            stroke, fill, tag = (234, 88, 12, 255), (234, 88, 12, 18), "full-page"
        else:
            stroke, fill, tag = (220, 38, 38, 255), (220, 38, 38, 26), kind

        draw.rectangle([(x0, y0), (x1, y1)], fill=fill, outline=stroke, width=3)
        m = re.search(r"p\d+-r\d+", reg["id"])
        short_id = m.group(0) if m else reg["id"]
        label = f"{short_id} [{tag}]"
        ly = max(banner_h + 2, y0 - 15)
        lw = len(label) * 7 + 8
        draw.rectangle([(x0, ly), (x0 + lw, ly + 15)], fill=stroke)
        draw.text((x0 + 4, ly + 2), label, fill=(255, 255, 255, 255), font=font)

    combined = Image.alpha_composite(out, overlay).convert("RGB")
    return combined


def extract_with_pymupdf(
    file_path: str | Path,
    output_dir: str | Path,
    render_dpi: int = DEFAULT_RENDER_DPI,
    max_render_pixels: int = DEFAULT_MAX_RENDER_PIXELS,
    max_file_size_bytes: int = DEFAULT_MAX_FILE_SIZE_BYTES,
    deadline_ms: float | None = None,
    write_images: bool = True,
    password: str | None = None,
) -> dict[str, Any]:
    t_start = time.perf_counter()
    p_path = Path(file_path)
    if not p_path.exists():
        raise FileNotFoundError(f"Input PDF not found: {p_path}")
    file_size = p_path.stat().st_size
    if file_size == 0:
        raise ValueError(f"Input PDF is empty (0 bytes): {p_path}")
    if file_size > max_file_size_bytes:
        raise ValueError(f"Input PDF exceeds max_file_size_bytes ({file_size} > {max_file_size_bytes})")

    raw_bytes = p_path.read_bytes()
    file_hash = hashlib.sha256(raw_bytes).hexdigest()
    filename = p_path.name
    doc_slug = slugify(filename)
    out_root = Path(output_dir)
    doc_out = out_root / doc_slug

    if write_images:
        for sub in ("pages", "annotated", "crops", "fullpage"):
            (doc_out / sub).mkdir(parents=True, exist_ok=True)

    def check_deadline(stage: str) -> None:
        if deadline_ms is not None and (time.perf_counter() - t_start) * 1000.0 > deadline_ms:
            raise TimeoutError(f"Extraction deadline ({deadline_ms}ms) exceeded during {stage}")

    doc = pymupdf.open(stream=raw_bytes, filetype="pdf")
    try:
        check_deadline("document-open")
        if doc.needs_pass:
            if not password or not doc.authenticate(password):
                raise PermissionError("PDF is encrypted and requires a valid password")

        num_pages = len(doc)
        if num_pages == 0:
            raise ValueError("PDF contains zero readable pages (malformed or truncated structure)")
        staged: list[dict[str, Any]] = []

        for page_idx in range(num_pages):
            page_num = page_idx + 1
            check_deadline(f"page-{page_num}-start")
            p_t0 = time.perf_counter()
            page = doc.load_page(page_idx)
            page_rect = page.rect  # Displayed (post-rotation, post-crop) top-left coordinate rect
            cropbox = page.cropbox
            mediabox = page.mediabox
            rotation = int(page.rotation)
            page_warnings: list[str] = []

            # 1. Native text blocks (line level)
            text_dict = page.get_text("dict", flags=pymupdf.TEXTFLAGS_DICT)
            blocks: list[dict[str, Any]] = []
            for blk in text_dict.get("blocks", []):
                if blk.get("type") != 0:
                    continue
                for line in blk.get("lines", []):
                    spans = line.get("spans", [])
                    line_txt = " ".join(s.get("text", "") for s in spans).strip()
                    line_txt = re.sub(r"\s+", " ", line_txt)
                    if not line_txt:
                        continue
                    lb = line["bbox"]
                    norm = normalize_rect(lb[0], lb[1], lb[2], lb[3], page)
                    if norm is None:
                        continue
                    first_span = spans[0] if spans else {}
                    blocks.append(
                        {
                            "id": f"p{page_num}-txt-{len(blocks) + 1}",
                            "text": line_txt,
                            "bbox": norm,
                            "rawBbox": {
                                "x0": round(lb[0], 2),
                                "y0": round(lb[1], 2),
                                "x1": round(lb[2], 2),
                                "y1": round(lb[3], 2),
                                "space": "pymupdf-displayed-pt-top-left",
                            },
                            "fontSizePt": round(float(first_span.get("size", 0.0)), 2),
                            "fontName": str(first_span.get("font", "")),
                            "lineCount": 1,
                        }
                    )
            full_text = "\n".join(b["text"] for b in blocks)

            # 2. Embedded images
            embedded_images: list[dict[str, Any]] = []
            img_infos = page.get_image_info(xrefs=True)
            for idx, info in enumerate(img_infos, start=1):
                ib = info.get("bbox")
                if not ib:
                    continue
                norm = normalize_rect(ib[0], ib[1], ib[2], ib[3], page)
                if norm is None:
                    continue
                embedded_images.append(
                    {
                        "id": f"p{page_num}-img-{idx}",
                        "bbox": norm,
                        "rawBbox": {
                            "x0": round(ib[0], 2),
                            "y0": round(ib[1], 2),
                            "x1": round(ib[2], 2),
                            "y1": round(ib[3], 2),
                            "space": "pymupdf-displayed-pt-top-left",
                        },
                        "pixelWidth": info.get("width"),
                        "pixelHeight": info.get("height"),
                        "objectKey": f"xref:{info.get('xref', 0)}",
                        "isFullPageCandidate": False,
                        "isDecorativeCandidate": False,
                        "notes": [],
                    }
                )

            # 3. Vector drawings (documented API: page.get_drawings())
            vector_prims: list[RawPrimitive] = []
            for d in page.get_drawings():
                r = d.get("rect")
                if r is None:
                    continue
                dtype = d.get("type", "")
                stroke_op = d.get("stroke_opacity")
                fill_op = d.get("fill_opacity")
                has_stroke = ("s" in dtype) and (d.get("color") is not None) and (stroke_op is None or stroke_op > 0.0)
                has_fill = ("f" in dtype) and (d.get("fill") is not None) and (fill_op is None or fill_op > 0.0)
                if not has_stroke and not has_fill:
                    continue
                norm = normalize_rect(r.x0, r.y0, r.x1, r.y1, page)
                if norm is None:
                    continue
                items = d.get("items", [])
                has_curves = any(it[0] == "c" for it in items if isinstance(it, (list, tuple)) and it)
                is_white = has_fill and (not has_stroke) and is_near_white(d.get("fill"))
                vector_prims.append(
                    RawPrimitive(
                        bbox=norm,
                        has_stroke=has_stroke,
                        has_fill=has_fill,
                        has_curves=has_curves,
                        is_white_fill_only=is_white,
                        segment_count=max(1, len(items)),
                    )
                )

            # 4. Built-in PyMuPDF table detection (page.find_tables())
            native_tables: list[dict[str, Any]] = []
            try:
                tf = page.find_tables()
                for t_idx, tbl in enumerate(tf.tables, start=1):
                    tb = tbl.bbox
                    norm = normalize_rect(tb[0], tb[1], tb[2], tb[3], page)
                    if norm is None:
                        continue
                    extracted_cells = tbl.extract()
                    non_empty_cells = sum(
                        1 for row in extracted_cells for c in row if c is not None and str(c).strip()
                    )
                    # Reject degenerate single-cell or empty decorative boxes detected by find_tables
                    if tbl.row_count < 2 or tbl.col_count < 2 or non_empty_cells < 3:
                        continue
                    native_tables.append(
                        {
                            "id": f"p{page_num}-tbl-{t_idx}",
                            "bbox": norm,
                            "rawBbox": {
                                "x0": round(tb[0], 2),
                                "y0": round(tb[1], 2),
                                "x1": round(tb[2], 2),
                                "y1": round(tb[3], 2),
                                "space": "pymupdf-displayed-pt-top-left",
                            },
                            "rowCount": int(tbl.row_count),
                            "colCount": int(tbl.col_count),
                            "source": "pymupdf-find-tables",
                            "extractedCells": extracted_cells,
                            "confidenceNote": f"PyMuPDF find_tables ({tbl.row_count}x{tbl.col_count}, {non_empty_cells} non-empty cells)",
                        }
                    )
            except Exception as exc:
                page_warnings.append(f"find_tables warning: {exc}")

            # 5. Render reference page at bounded scale/DPI
            eff_scale, eff_dpi, clamped = compute_effective_scale(
                page_rect.width, page_rect.height, render_dpi, max_render_pixels
            )
            if clamped:
                page_warnings.append(
                    f"Render DPI clamped from {render_dpi} to {eff_dpi} (scale={eff_scale:.4f}) to respect maxRenderPixels={max_render_pixels}"
                )
            pix = page.get_pixmap(matrix=pymupdf.Matrix(eff_scale, eff_scale), alpha=False)
            ref_img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            non_white_frac = compute_non_white_fraction(ref_img)

            check_deadline(f"page-{page_num}-post-render")

            staged.append(
                {
                    "pageNumber": page_num,
                    "pageIndex": page_idx,
                    "pageRect": page_rect,
                    "dimensions": {
                        "displayedWidthPt": round(page_rect.width, 2),
                        "displayedHeightPt": round(page_rect.height, 2),
                        "mediaBox": [round(mediabox.x0, 2), round(mediabox.y0, 2), round(mediabox.x1, 2), round(mediabox.y1, 2)],
                        "cropBox": [round(cropbox.x0, 2), round(cropbox.y0, 2), round(cropbox.x1, 2), round(cropbox.y1, 2)],
                        "coordinateSystem": "normalized-top-left-displayed",
                        "nativeCoordinateSystem": "pymupdf-displayed-pt-top-left",
                    },
                    "rotation": rotation,
                    "extractMs": (time.perf_counter() - p_t0) * 1000.0,
                    "extractedNativeText": full_text,
                    "nativeTextBlocks": blocks,
                    "embeddedImages": embedded_images,
                    "vectorPrimitives": vector_prims,
                    "nativeTables": native_tables,
                    "nonWhitePixelFraction": non_white_frac,
                    "refImg": ref_img,
                    "effDpi": eff_dpi,
                    "pageWarnings": page_warnings,
                }
            )

        det_t0 = time.perf_counter()
        detections = detect_document_regions(doc_slug, staged)
        det_per_page_ms = ((time.perf_counter() - det_t0) * 1000.0) / max(1, len(staged))

        page_results: list[dict[str, Any]] = []
        for sp, det in zip(staged, detections):
            check_deadline(f"page-{sp['pageNumber']}-artifacts")
            art_t0 = time.perf_counter()
            page_tag = f"page-{sp['pageNumber']:02d}"
            ref_img: Image.Image = sp["refImg"]
            artifacts: dict[str, Any] = {
                "referenceImageWidth": ref_img.width,
                "referenceImageHeight": ref_img.height,
            }

            page_res: dict[str, Any] = {
                "pageNumber": sp["pageNumber"],
                "dimensions": sp["dimensions"],
                "rotation": sp["rotation"],
                "processingDurationMs": 0.0,
                "extractedNativeText": sp["extractedNativeText"],
                "nativeTextCharCount": len(sp["extractedNativeText"]),
                "nativeTextBlocks": sp["nativeTextBlocks"],
                "embeddedImageCandidates": det["embeddedImageCandidates"],
                "vectorDrawingCandidates": det["vectorDrawingCandidates"],
                "tableCandidates": det["tableCandidates"],
                "proposedVisualRegions": det["proposedVisualRegions"],
                "pageRouting": det["pageRouting"],
                "routingReasons": det["routingReasons"],
                "limitations": det["limitations"] + sp["pageWarnings"],
                "artifacts": artifacts,
            }

            if write_images:
                ref_rel = f"{doc_slug}/pages/{page_tag}.png"
                ref_img.save(out_root / ref_rel)
                artifacts["referenceImagePath"] = ref_rel

                ann_rel = f"{doc_slug}/annotated/{page_tag}-annotated.png"
                draw_annotated(ref_img, page_res).save(out_root / ann_rel)
                artifacts["annotatedImagePath"] = ann_rel

                if det["pageRouting"] in ("full-page-vision", "native-plus-full-page"):
                    fp_rel = f"{doc_slug}/fullpage/{page_tag}-fullpage.png"
                    ref_img.save(out_root / fp_rel)
                    artifacts["fullPageFallbackPath"] = fp_rel

                # Render clipped crops directly via PyMuPDF page.get_pixmap(clip=...)
                page_obj = doc.load_page(sp["pageIndex"])
                pr: pymupdf.Rect = sp["pageRect"]
                for reg in page_res["proposedVisualRegions"]:
                    if not reg["includedForVision"] or reg["kind"] == "full-page":
                        continue
                    b = reg["bbox"]
                    clip = pymupdf.Rect(
                        pr.x0 + b["x0"] * pr.width,
                        pr.y0 + b["y0"] * pr.height,
                        pr.x0 + b["x1"] * pr.width,
                        pr.y0 + b["y1"] * pr.height,
                    )
                    clip = clip & pr
                    if clip.is_empty or clip.width < 1 or clip.height < 1:
                        continue
                    crop_scale, crop_dpi, _ = compute_effective_scale(clip.width, clip.height, sp["effDpi"], max_render_pixels)
                    cpix = page_obj.get_pixmap(matrix=pymupdf.Matrix(crop_scale, crop_scale), clip=clip, alpha=False)
                    crop_rel = f"{doc_slug}/crops/{reg['id']}.png"
                    cpix.save(str(out_root / crop_rel))
                    reg["crop"] = {
                        "regionId": reg["id"],
                        "sourceDocument": filename,
                        "pageNumber": sp["pageNumber"],
                        "normalizedBbox": b,
                        "relativePath": crop_rel,
                        "pixelWidth": cpix.width,
                        "pixelHeight": cpix.height,
                        "dpi": crop_dpi,
                    }

            page_res["processingDurationMs"] = round(
                sp["extractMs"] + det_per_page_ms + (time.perf_counter() - art_t0) * 1000.0, 2
            )
            page_results.append(page_res)

        total_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
        doc_result = {
            "schemaVersion": "exp05-v1",
            "filename": filename,
            "filePath": str(p_path.resolve()),
            "fileSizeBytes": file_size,
            "fileHashSha256": file_hash,
            "parserName": "PyMuPDF",
            "parserVersion": pymupdf.version[0],
            "runtimeInfo": f"Python {platform.python_version()} ({platform.system()}/{platform.machine()}) + MuPDF {pymupdf.version[1]}",
            "physicalPageCount": num_pages,
            "processingDurationMs": total_ms,
            "renderDpi": render_dpi,
            "maxRenderPixels": max_render_pixels,
            "peakRssMb": get_peak_rss_mb(),
            "extractionWarnings": [],
            "pages": page_results,
        }

        if write_images:
            (doc_out / "extraction.json").write_text(json.dumps(doc_result, indent=2), encoding="utf-8")

        return doc_result
    finally:
        doc.close()


CORPUS_ORDER = [
    "synthetic-eval.pdf",
    "Pdf Diagram Testing.pdf",
    "Pdf Math Testing.pdf",
    "Pdf Table Testing.pdf",
    "Pdf Scanned Exam Testing.pdf",
]


def summarize(doc: dict[str, Any]) -> None:
    print(f"\n=== PyMuPDF {doc['parserVersion']}: {doc['filename']} ===")
    print(
        f"Pages: {doc['physicalPageCount']} | Total: {doc['processingDurationMs']} ms | "
        f"Peak RSS: {doc['peakRssMb']} MB | SHA256: {doc['fileHashSha256'][:12]}..."
    )
    for p in doc["pages"]:
        vis = sum(1 for r in p["proposedVisualRegions"] if r["includedForVision"])
        deco = sum(1 for r in p["proposedVisualRegions"] if r["isDecorative"])
        d = p["dimensions"]
        print(
            f"  p{p['pageNumber']:02d} [{d['displayedWidthPt']}x{d['displayedHeightPt']} rot={p['rotation']}] "
            f"route={p['pageRouting']:<21} chars={p['nativeTextCharCount']:>4} "
            f"imgs={len(p['embeddedImageCandidates'])} vecs={len(p['vectorDrawingCandidates'])} "
            f"tbls={len(p['tableCandidates'])} vis={vis} deco={deco} ({p['processingDurationMs']}ms)"
        )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", action="append", default=[])
    ap.add_argument("--dpi", type=int, default=DEFAULT_RENDER_DPI)
    ap.add_argument("--output-dir", default="outputs/pymupdf")
    ap.add_argument("--benchmark", action="store_true")
    args = ap.parse_args()

    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures_dir = Path("fixtures").resolve()

    files = [Path(f).resolve() for f in args.file]
    if not files:
        files = [fixtures_dir / name for name in CORPUS_ORDER if (fixtures_dir / name).exists()]

    bench_records = []
    for f in files:
        t0 = time.perf_counter()
        res_cold = extract_with_pymupdf(f, out_dir, render_dpi=args.dpi, write_images=True)
        cold_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        summarize(res_cold)

        warm_ms = cold_ms
        peak_rss = res_cold["peakRssMb"]
        if args.benchmark:
            t1 = time.perf_counter()
            res_warm = extract_with_pymupdf(f, out_dir, render_dpi=args.dpi, write_images=True)
            warm_ms = round((time.perf_counter() - t1) * 1000.0, 2)
            peak_rss = max(peak_rss, res_warm["peakRssMb"])
            print(
                f"  [benchmark] cold={cold_ms}ms warm={warm_ms}ms "
                f"perPageWarm={warm_ms / max(1, res_cold['physicalPageCount']):.2f}ms"
            )

        routing_counts: dict[str, int] = {}
        total_chars = 0
        total_regions = 0
        total_crops = 0
        for p in res_cold["pages"]:
            routing_counts[p["pageRouting"]] = routing_counts.get(p["pageRouting"], 0) + 1
            total_chars += p["nativeTextCharCount"]
            total_regions += sum(1 for r in p["proposedVisualRegions"] if r["includedForVision"])
            total_crops += sum(1 for r in p["proposedVisualRegions"] if r.get("crop") is not None)

        bench_records.append(
            {
                "filename": res_cold["filename"],
                "pageCount": res_cold["physicalPageCount"],
                "coldDurationMs": cold_ms,
                "warmDurationMs": warm_ms,
                "perPageWarmMs": round(warm_ms / max(1, res_cold["physicalPageCount"]), 2),
                "peakRssMb": peak_rss,
                "totalNativeChars": total_chars,
                "totalIncludedRegions": total_regions,
                "totalCrops": total_crops,
                "routingCounts": routing_counts,
            }
        )

    if args.benchmark:
        summary_path = out_dir / "benchmark-summary.json"
        summary_path.write_text(
            json.dumps(
                {
                    "parser": "PyMuPDF",
                    "parserVersion": pymupdf.version[0],
                    "mupdfVersion": pymupdf.version[1],
                    "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "renderDpi": args.dpi,
                    "documents": bench_records,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        print(f"\nWrote PyMuPDF benchmark summary to {summary_path}")


if __name__ == "__main__":
    main()
