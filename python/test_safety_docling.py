from __future__ import annotations

import json
import os
import time
from pathlib import Path

_MODEL_CACHE = Path("tmp/docling-models").resolve()
os.environ.setdefault("HF_HOME", str(_MODEL_CACHE))
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

from docling_extractor import build_converter

FIXTURE_DIR = Path("tmp/safety-fixtures").resolve()
OUT_DIR = Path("outputs/safety/docling").resolve()


def run_case(name: str, fn) -> dict:
    t0 = time.perf_counter()
    try:
        detail = fn()
        return {"testName": name, "passed": True, "durationMs": round((time.perf_counter() - t0) * 1000, 2), "detail": detail}
    except Exception as exc:
        return {"testName": name, "passed": False, "durationMs": round((time.perf_counter() - t0) * 1000, 2), "detail": f"FAILED: {exc}"}


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    conv, init_ms = build_converter(150)

    def check_reject(path: Path, label: str) -> str:
        try:
            res = conv.convert(str(path))
            status = str(getattr(res, "status", ""))
            if "FAILURE" in status.upper() or len(res.document.pages) == 0:
                return f"Rejected cleanly via status={status}, pages={len(res.document.pages)}"
            raise AssertionError(f"Expected {label} to fail, got status={status}, pages={len(res.document.pages)}")
        except AssertionError:
            raise
        except Exception as exc:
            return f"Rejected cleanly via {type(exc).__name__}: {str(exc)[:140]}"

    results = [
        run_case("malformed-pdf", lambda: check_reject(FIXTURE_DIR / "malformed.pdf", "malformed")),
        run_case("encrypted-pdf", lambda: check_reject(FIXTURE_DIR / "encrypted.pdf", "encrypted")),
        run_case("empty-input", lambda: check_reject(FIXTURE_DIR / "empty.pdf", "empty")),
        run_case("missing-file", lambda: check_reject(FIXTURE_DIR / "does-not-exist.pdf", "missing")),
        run_case(
            "resource-cleanup-after-failure",
            lambda: (
                (tmp := FIXTURE_DIR / "cleanup-docling.pdf").write_bytes(b"%PDF-1.7\nBAD"),
                check_reject(tmp, "cleanup-target"),
                os.unlink(tmp),
                "Released handle cleanly and allowed immediate file unlink on Windows",
            )[-1],
        ),
    ]

    import importlib.metadata

    report = {
        "parser": "Docling",
        "parserVersion": importlib.metadata.version("docling"),
        "pipelineInitMs": init_ms,
        "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "passedCount": sum(1 for r in results if r["passed"]),
        "totalCount": len(results),
        "results": results,
    }
    (OUT_DIR / "safety-results.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    print(f"\n=== Docling Safety Tests: {report['passedCount']}/{report['totalCount']} passed ===")
    for r in results:
        print(f"  [{'PASS' if r['passed'] else 'FAIL'}] {r['testName']} ({r['durationMs']}ms): {r['detail']}")


if __name__ == "__main__":
    main()
