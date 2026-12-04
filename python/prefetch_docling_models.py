from __future__ import annotations

import json
import os
import time
from pathlib import Path

MODEL_DIR = Path("tmp/docling-models").resolve()
MODEL_DIR.mkdir(parents=True, exist_ok=True)
os.environ["HF_HOME"] = str(MODEL_DIR)

from docling.datamodel.accelerator_options import AcceleratorDevice, AcceleratorOptions
from docling.datamodel.base_models import InputFormat
from docling.datamodel.pipeline_options import PdfPipelineOptions
from docling.document_converter import DocumentConverter, PdfFormatOption


def main() -> None:
    t0 = time.perf_counter()
    opts = PdfPipelineOptions(
        do_ocr=False,
        do_table_structure=True,
        do_picture_classification=False,
        do_picture_description=False,
        enable_remote_services=False,
        generate_page_images=True,
        generate_picture_images=True,
        accelerator_options=AcceleratorOptions(device=AcceleratorDevice.CPU),
    )
    conv = DocumentConverter(format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})
    conv.initialize_pipeline(InputFormat.PDF)
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)

    total_bytes = sum(p.stat().st_size for p in MODEL_DIR.rglob("*") if p.is_file())
    repos = sorted([p.name for p in (MODEL_DIR / "hub").glob("models--*")]) if (MODEL_DIR / "hub").exists() else []
    summary = {
        "modelCacheDir": str(MODEL_DIR),
        "downloadAndInitMs": elapsed_ms,
        "totalModelBytes": total_bytes,
        "totalModelMb": round(total_bytes / (1024 * 1024), 2),
        "downloadedModelRepos": repos,
    }
    Path("outputs/docling").mkdir(parents=True, exist_ok=True)
    Path("outputs/docling/model-download-summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
