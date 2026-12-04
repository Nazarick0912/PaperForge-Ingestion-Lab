from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import re
import time
from pathlib import Path
from typing import Any

import psutil
from PIL import Image, ImageDraw, ImageFont

# Point HuggingFace cache strictly to local prefetched model cache and enforce offline mode
_MODEL_CACHE = Path("tmp/docling-models").resolve()
os.environ.setdefault("HF_HOME", str(_MODEL_CACHE))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption
from docling_core.types.doc import (
    CoordOrigin,
    DocItemLabel,
    PictureItem,
    TableItem,
    TextItem,
)

DEFAULT_RENDER_DPI = 150
DEFAULT_MAX_RENDER_PIXELS = 16_000_000

CORPUS_ORDER = [
    "synthetic-eval.pdf",
    "Pdf Diagram Testing.pdf",
    "Pdf Math Testing.pdf",
    "Pdf Table Testing.pdf",
    "Pdf Scanned Exam Testing.pdf",
]


def get_peak_rss_mb() -> float:
    mem = psutil.Process().memory_info()
    peak = getattr(mem, "peak_wset", None) or mem.rss
    return round(peak / (1024 * 1024), 2)


def slugify(filename: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", Path(filename).stem.lower()).strip("-")


def clamp01(v: float) -> float:
    return max(0.0, min(1.0, float(v)))


def round4(v: float) -> float:
    return round(float(v), 4)


def bbox_to_norm(bbox: Any, page_w: float, page_h: float) -> dict[str, float]:
    if page_w <= 0 or page_h <= 0:
        return {"x0": 0.0, "y0": 0.0, "x1": 0.0, "y1": 0.0}
    if getattr(bbox, "coord_origin", None) == CoordOrigin.BOTTOMLEFT:
        tl = bbox.to_top_left_origin(page_height=page_h)
    else:
        tl = bbox
    x0 = min(tl.l, tl.r) / page_w
    x1 = max(tl.l, tl.r) / page_w
    y0 = min(tl.t, tl.b) / page_h
    y1 = max(tl.t, tl.b) / page_h
    return {
        "x0": round4(clamp01(x0)),
        "y0": round4(clamp01(y0)),
        "x1": round4(clamp01(x1)),
        "y1": round4(clamp01(y1)),
    }


def bw(b: dict[str, float]) -> float:
    return max(0.0, b["x1"] - b["x0"])


def bh(b: dict[str, float]) -> float:
    return max(0.0, b["y1"] - b["y0"])


def barea(b: dict[str, float]) -> float:
    return bw(b) * bh(b)


def quantize_sig(b: dict[str, float], kind: str) -> str:
    q = lambda v: round(v * 50)
    return f"{kind}:{q(b['x0'])},{q(b['y0'])},{q(b['x1'])},{q(b['y1'])}"


def is_near_edge(b: dict[str, float]) -> bool:
    return b["y1"] <= 0.14 or b["y0"] >= 0.86 or b["x1"] <= 0.12 or b["x0"] >= 0.88


def expand_bbox(b: dict[str, float], px: float, py: float) -> dict[str, float]:
    return {
        "x0": round4(clamp01(b["x0"] - px)),
        "y0": round4(clamp01(b["y0"] - py)),
        "x1": round4(clamp01(b["x1"] + px)),
        "y1": round4(clamp01(b["y1"] + py)),
    }


def compute_non_white_fraction(img: Image.Image) -> float:
    hist = img.convert("L").histogram()
    total = sum(hist)
    return sum(hist[:245]) / total if total > 0 else 0.0


def draw_annotated(ref_img: Image.Image, page_res: dict[str, Any]) -> Image.Image:
    w, h = ref_img.size
    banner_h = 34
    out = Image.new("RGBA", (w, h + banner_h), (255, 255, 255, 255))
    out.paste(ref_img.convert("RGBA"), (0, banner_h))

    overlay = Image.new("RGBA", out.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    font = ImageFont.load_default()

    draw.rectangle([(0, 0), (w, banner_h)], fill=(15, 23, 42, 255))
    active_c = sum(1 for r in page_res["proposedVisualRegions"] if r["includedForVision"])
    deco_c = sum(1 for r in page_res["proposedVisualRegions"] if r["isDecorative"])
    banner_text = (
        f"Docling | Page {page_res['pageNumber']} | Route: {page_res['pageRouting']} | "
        f"Regions: {active_c} | Deco: {deco_c} | Text: {page_res['nativeTextCharCount']} ch"
    )
    draw.text((12, 10), banner_text, fill=(248, 250, 252, 255), font=font)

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

    return Image.alpha_composite(out, overlay).convert("RGB")


def build_converter(render_dpi: int) -> tuple[DocumentConverter, float]:
    t0 = time.perf_counter()
    pipeline_options = PdfPipelineOptions(
        do_ocr=False,
        do_table_structure=True,
        do_picture_classification=False,
        do_picture_description=False,
        enable_remote_services=False,
        generate_page_images=True,
        generate_picture_images=True,
        images_scale=render_dpi / 72.0,
        accelerator_options=AcceleratorOptions(device=AcceleratorDevice.CPU),
    )
    converter = DocumentConverter(
        format_options={
            InputFormat.PDF: PdfFormatOption(pipeline_options=pipeline_options),
        }
    )
    converter.initialize_pipeline(InputFormat.PDF)
    init_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return converter, init_ms


def extract_with_docling(
    converter: DocumentConverter,
    file_path: Path,
    output_dir: Path,
    render_dpi: int = DEFAULT_RENDER_DPI,
    write_images: bool = True,
) -> dict[str, Any]:
    import importlib.metadata

    docling_ver = importlib.metadata.version("docling")
    t_start = time.perf_counter()
    raw_bytes = file_path.read_bytes()
    file_hash = hashlib.sha256(raw_bytes).hexdigest()
    filename = file_path.name
    doc_slug = slugify(filename)
    doc_out = output_dir / doc_slug

    if write_images:
        for sub in ("pages", "annotated", "crops", "fullpage"):
            (doc_out / sub).mkdir(parents=True, exist_ok=True)

    conv_res = converter.convert(str(file_path))
    doc = conv_res.document

    num_pages = len(doc.pages)
    per_page_text: dict[int, list[dict[str, Any]]] = {p: [] for p in range(1, num_pages + 1)}
    per_page_pics: dict[int, list[dict[str, Any]]] = {p: [] for p in range(1, num_pages + 1)}
    per_page_tables: dict[int, list[dict[str, Any]]] = {p: [] for p in range(1, num_pages + 1)}
    per_page_formulas: dict[int, list[dict[str, Any]]] = {p: [] for p in range(1, num_pages + 1)}
    per_page_labels: dict[int, list[str]] = {p: [] for p in range(1, num_pages + 1)}

    page_sizes: dict[int, tuple[float, float]] = {}
    for pno, page_obj in doc.pages.items():
        page_sizes[pno] = (float(page_obj.size.width), float(page_obj.size.height))

    # Walk document in Docling's semantic reading order
    for item, _level in doc.iterate_items():
        provs = getattr(item, "prov", None) or []
        if not provs:
            continue
        for prov in provs:
            pno = int(prov.page_no)
            if pno not in page_sizes:
                continue
            pw, ph = page_sizes[pno]
            norm = bbox_to_norm(prov.bbox, pw, ph)
            label_str = str(getattr(item, "label", "unknown"))
            per_page_labels[pno].append(label_str)

            if isinstance(item, PictureItem):
                idx = len(per_page_pics[pno]) + 1
                is_full = barea(norm) >= 0.72 or (bw(norm) >= 0.85 and bh(norm) >= 0.82)
                per_page_pics[pno].append(
                    {
                        "id": f"p{pno}-pic-{idx}",
                        "bbox": norm,
                        "isFullPageCandidate": is_full,
                        "isDecorativeCandidate": False,
                        "notes": [f"docling-label:{label_str}"],
                    }
                )
            elif isinstance(item, TableItem):
                idx = len(per_page_tables[pno]) + 1
                cells: list[list[str]] = []
                row_c = None
                col_c = None
                try:
                    grid = item.data.grid
                    row_c = len(grid)
                    col_c = len(grid[0]) if grid else 0
                    cells = [[c.text for c in row] for row in grid]
                except Exception:
                    pass
                per_page_tables[pno].append(
                    {
                        "id": f"p{pno}-tbl-{idx}",
                        "bbox": norm,
                        "rowCount": row_c,
                        "colCount": col_c,
                        "source": "docling-tableformer",
                        "extractedCells": cells if cells else None,
                        "confidenceNote": f"Docling TableFormer ({row_c}x{col_c})",
                    }
                )
            elif isinstance(item, TextItem):
                txt = (item.text or "").strip()
                if item.label == DocItemLabel.FORMULA:
                    idx = len(per_page_formulas[pno]) + 1
                    per_page_formulas[pno].append(
                        {
                            "id": f"p{pno}-eq-{idx}",
                            "bbox": norm,
                            "text": txt,
                        }
                    )
                if txt:
                    idx = len(per_page_text[pno]) + 1
                    per_page_text[pno].append(
                        {
                            "id": f"p{pno}-txt-{idx}",
                            "text": txt,
                            "bbox": norm,
                            "fontName": label_str,
                            "lineCount": 1,
                        }
                    )

    # Cross-page repeated decorative picture detection (matching Stage A/B criteria)
    if num_pages >= 3:
        sig_pages: dict[str, set[int]] = {}
        for pno in range(1, num_pages + 1):
            for pic in per_page_pics[pno]:
                if not pic["isFullPageCandidate"] and (barea(pic["bbox"]) <= 0.08 or is_near_edge(pic["bbox"])):
                    sig_pages.setdefault(quantize_sig(pic["bbox"], "pic"), set()).add(pno)
        threshold = max(3, int((num_pages * 0.45) + 0.9999))
        for pno in range(1, num_pages + 1):
            for pic in per_page_pics[pno]:
                hits = len(sig_pages.get(quantize_sig(pic["bbox"], "pic"), set()))
                if hits >= threshold and (barea(pic["bbox"]) <= 0.08 or is_near_edge(pic["bbox"])):
                    pic["isDecorativeCandidate"] = True
                    pic["notes"].append(f"repeated-across-{hits}-of-{num_pages}-pages")

    convert_ms = (time.perf_counter() - t_start) * 1000.0
    per_page_base_ms = convert_ms / max(1, num_pages)

    page_results: list[dict[str, Any]] = []
    for pno in range(1, num_pages + 1):
        art_t0 = time.perf_counter()
        pw, ph = page_sizes[pno]
        page_obj = doc.pages[pno]
        ref_img: Image.Image | None = None
        if page_obj.image is not None and page_obj.image.pil_image is not None:
            ref_img = page_obj.image.pil_image.convert("RGB")

        non_white = compute_non_white_fraction(ref_img) if ref_img is not None else None
        text_blocks = per_page_text[pno]
        full_text = "\n".join(b["text"] for b in text_blocks)
        non_ws_chars = len(re.sub(r"\s+", "", full_text))
        pics = per_page_pics[pno]
        tables = per_page_tables[pno]
        formulas = per_page_formulas[pno]

        non_deco_pics = [x for x in pics if not x["isDecorativeCandidate"]]
        deco_pics = [x for x in pics if x["isDecorativeCandidate"]]
        total_pic_area = sum(barea(x["bbox"]) for x in non_deco_pics)
        has_full_pic = any(x["isFullPageCandidate"] for x in non_deco_pics) or total_pic_area >= 0.72

        proposed: list[dict[str, Any]] = []
        reasons: list[str] = []
        limitations: list[str] = ["OCR, remote services, and picture descriptions disabled (local CPU layout + TableFormer)."]

        if (
            non_ws_chars == 0
            and not non_deco_pics
            and not tables
            and not formulas
            and (non_white is None or non_white < 0.001)
        ):
            route = "blank-page"
            reasons.append("Zero native text, zero layout visual elements, and blank rendered page.")
        elif (has_full_pic or (non_white is not None and non_white >= 0.005)) and non_ws_chars < 50:
            route = "full-page-vision"
            reasons.append(
                f"Negligible native text ({non_ws_chars} chars, OCR disabled) with visible page content (nonWhite={non_white:.3f}, picArea={total_pic_area:.2f})."
            )
            proposed.append(
                {
                    "id": f"{doc_slug}-p{pno:02d}-r01-fullpage",
                    "kind": "full-page",
                    "bbox": {"x0": 0.0, "y0": 0.0, "x1": 1.0, "y1": 1.0},
                    "includedForVision": True,
                    "isDecorative": False,
                    "reasons": ["Image-only / scanned page requires full-page vision."],
                    "sourceCandidateIds": [x["id"] for x in non_deco_pics],
                }
            )
        else:
            r_idx = 0
            for pic in non_deco_pics:
                r_idx += 1
                proposed.append(
                    {
                        "id": f"{doc_slug}-p{pno:02d}-r{r_idx:02d}-embedded-image",
                        "kind": "full-page" if pic["isFullPageCandidate"] else "embedded-image",
                        "bbox": expand_bbox(pic["bbox"], 0.008, 0.006),
                        "includedForVision": True,
                        "isDecorative": False,
                        "reasons": ["Docling semantic PictureItem"],
                        "sourceCandidateIds": [pic["id"]],
                    }
                )
            for tbl in tables:
                r_idx += 1
                proposed.append(
                    {
                        "id": f"{doc_slug}-p{pno:02d}-r{r_idx:02d}-table",
                        "kind": "table",
                        "bbox": expand_bbox(tbl["bbox"], 0.008, 0.006),
                        "includedForVision": True,
                        "isDecorative": False,
                        "reasons": [tbl["confidenceNote"]],
                        "sourceCandidateIds": [tbl["id"]],
                    }
                )
            for eq in formulas:
                r_idx += 1
                proposed.append(
                    {
                        "id": f"{doc_slug}-p{pno:02d}-r{r_idx:02d}-equation-candidate",
                        "kind": "equation-candidate",
                        "bbox": expand_bbox(eq["bbox"], 0.008, 0.006),
                        "includedForVision": True,
                        "isDecorative": False,
                        "reasons": ["Docling semantic FormulaItem"],
                        "sourceCandidateIds": [eq["id"]],
                    }
                )
            for deco in deco_pics:
                r_idx += 1
                proposed.append(
                    {
                        "id": f"{doc_slug}-p{pno:02d}-r{r_idx:02d}-decorative",
                        "kind": "decorative",
                        "bbox": deco["bbox"],
                        "includedForVision": False,
                        "isDecorative": True,
                        "reasons": deco["notes"],
                        "sourceCandidateIds": [deco["id"]],
                    }
                )

            active = [r for r in proposed if r["includedForVision"]]
            active_area = sum(barea(r["bbox"]) for r in active)
            if has_full_pic or active_area >= 0.68 or len(active) >= 10:
                route = "native-plus-full-page"
                reasons.append(f"Visual regions cover {active_area * 100:.1f}% across {len(active)} regions.")
            elif active:
                route = "native-plus-regions"
                kinds = ", ".join(sorted({r["kind"] for r in active}))
                reasons.append(f"Native text ({non_ws_chars} chars) alongside {len(active)} semantic visual region(s) [{kinds}].")
            else:
                route = "native-only"
                reasons.append(f"Native text ({non_ws_chars} chars) with zero semantic visual regions.")

        artifacts: dict[str, Any] = {}
        if ref_img is not None:
            artifacts["referenceImageWidth"] = ref_img.width
            artifacts["referenceImageHeight"] = ref_img.height

        page_res: dict[str, Any] = {
            "pageNumber": pno,
            "dimensions": {
                "displayedWidthPt": round(pw, 2),
                "displayedHeightPt": round(ph, 2),
                "mediaBox": [0.0, 0.0, round(pw, 2), round(ph, 2)],
                "cropBox": [0.0, 0.0, round(pw, 2), round(ph, 2)],
                "coordinateSystem": "normalized-top-left-displayed",
                "nativeCoordinateSystem": "docling-page-points",
            },
            "rotation": 0,
            "processingDurationMs": 0.0,
            "extractedNativeText": full_text,
            "nativeTextCharCount": len(full_text),
            "nativeTextBlocks": text_blocks,
            "embeddedImageCandidates": pics,
            "vectorDrawingCandidates": [],
            "tableCandidates": tables,
            "proposedVisualRegions": proposed,
            "pageRouting": route,
            "routingReasons": reasons,
            "limitations": limitations,
            "artifacts": artifacts,
        }

        if write_images and ref_img is not None:
            page_tag = f"page-{pno:02d}"
            ref_rel = f"{doc_slug}/pages/{page_tag}.png"
            ref_img.save(output_dir / ref_rel)
            artifacts["referenceImagePath"] = ref_rel

            ann_rel = f"{doc_slug}/annotated/{page_tag}-annotated.png"
            draw_annotated(ref_img, page_res).save(output_dir / ann_rel)
            artifacts["annotatedImagePath"] = ann_rel

            if route in ("full-page-vision", "native-plus-full-page"):
                fp_rel = f"{doc_slug}/fullpage/{page_tag}-fullpage.png"
                ref_img.save(output_dir / fp_rel)
                artifacts["fullPageFallbackPath"] = fp_rel

            rw, rh = ref_img.size
            for reg in page_res["proposedVisualRegions"]:
                if not reg["includedForVision"] or reg["kind"] == "full-page":
                    continue
                b = reg["bbox"]
                x0 = max(0, int(b["x0"] * rw))
                y0 = max(0, int(b["y0"] * rh))
                x1 = min(rw, int(b["x1"] * rw + 0.9999))
                y1 = min(rh, int(b["y1"] * rh + 0.9999))
                if x1 <= x0 or y1 <= y0:
                    continue
                crop_img = ref_img.crop((x0, y0, x1, y1))
                crop_rel = f"{doc_slug}/crops/{reg['id']}.png"
                crop_img.save(output_dir / crop_rel)
                reg["crop"] = {
                    "regionId": reg["id"],
                    "sourceDocument": filename,
                    "pageNumber": pno,
                    "normalizedBbox": b,
                    "relativePath": crop_rel,
                    "pixelWidth": crop_img.width,
                    "pixelHeight": crop_img.height,
                    "dpi": render_dpi,
                }

        page_res["processingDurationMs"] = round(per_page_base_ms + (time.perf_counter() - art_t0) * 1000.0, 2)
        page_results.append(page_res)

    total_ms = round((time.perf_counter() - t_start) * 1000.0, 2)
    doc_result = {
        "schemaVersion": "exp05-v1",
        "filename": filename,
        "filePath": str(file_path.resolve()),
        "fileSizeBytes": len(raw_bytes),
        "fileHashSha256": file_hash,
        "parserName": "Docling",
        "parserVersion": docling_ver,
        "runtimeInfo": f"Python {platform.python_version()} ({platform.system()}/{platform.machine()}) CPU-only (OCR=off)",
        "physicalPageCount": num_pages,
        "processingDurationMs": total_ms,
        "renderDpi": render_dpi,
        "maxRenderPixels": DEFAULT_MAX_RENDER_PIXELS,
        "peakRssMb": get_peak_rss_mb(),
        "extractionWarnings": [],
        "pages": page_results,
    }

    if write_images:
        (doc_out / "extraction.json").write_text(json.dumps(doc_result, indent=2), encoding="utf-8")
    return doc_result


def summarize(doc: dict[str, Any]) -> None:
    print(f"\n=== Docling {doc['parserVersion']}: {doc['filename']} ===")
    print(
        f"Pages: {doc['physicalPageCount']} | Total: {doc['processingDurationMs']} ms | "
        f"Peak RSS: {doc['peakRssMb']} MB | SHA256: {doc['fileHashSha256'][:12]}..."
    )
    for p in doc["pages"]:
        vis = sum(1 for r in p["proposedVisualRegions"] if r["includedForVision"])
        deco = sum(1 for r in p["proposedVisualRegions"] if r["isDecorative"])
        d = p["dimensions"]
        print(
            f"  p{p['pageNumber']:02d} [{d['displayedWidthPt']}x{d['displayedHeightPt']}] "
            f"route={p['pageRouting']:<21} chars={p['nativeTextCharCount']:>4} "
            f"pics={len(p['embeddedImageCandidates'])} tbls={len(p['tableCandidates'])} "
            f"vis={vis} deco={deco} ({p['processingDurationMs']}ms)"
        )


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", action="append", default=[])
    ap.add_argument("--dpi", type=int, default=DEFAULT_RENDER_DPI)
    ap.add_argument("--output-dir", default="outputs/docling")
    ap.add_argument("--benchmark", action="store_true")
    args = ap.parse_args()

    out_dir = Path(args.output_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    fixtures_dir = Path("fixtures").resolve()

    files = [Path(f).resolve() for f in args.file]
    if not files:
        files = [fixtures_dir / name for name in CORPUS_ORDER if (fixtures_dir / name).exists()]

    print("Initializing Docling CPU pipeline (OCR=off, TableFormer=on, remote=off)...")
    converter, init_ms = build_converter(args.dpi)
    print(f"Docling pipeline initialized in {init_ms} ms (Peak RSS: {get_peak_rss_mb()} MB)")

    bench_records = []
    for idx, f in enumerate(files):
        t0 = time.perf_counter()
        res_cold = extract_with_docling(converter, f, out_dir, render_dpi=args.dpi, write_images=True)
        cold_ms = round((time.perf_counter() - t0) * 1000.0, 2)
        summarize(res_cold)

        warm_ms = cold_ms
        peak_rss = res_cold["peakRssMb"]
        if args.benchmark:
            t1 = time.perf_counter()
            res_warm = extract_with_docling(converter, f, out_dir, render_dpi=args.dpi, write_images=True)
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
        import importlib.metadata

        summary_path = out_dir / "benchmark-summary.json"
        summary_path.write_text(
            json.dumps(
                {
                    "parser": "Docling",
                    "parserVersion": importlib.metadata.version("docling"),
                    "pipelineInitMs": init_ms,
                    "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "renderDpi": args.dpi,
                    "documents": bench_records,
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        print(f"\nWrote Docling benchmark summary to {summary_path}")


if __name__ == "__main__":
    main()
