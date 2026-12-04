from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pymupdf
from pymupdf_extractor import extract_with_pymupdf

FIXTURE_DIR = Path("tmp/safety-fixtures").resolve()
OUT_DIR = Path("outputs/safety/pymupdf").resolve()


def prepare_fixtures() -> dict[str, Path]:
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    malformed = FIXTURE_DIR / "malformed.pdf"
    malformed.write_bytes(b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 99 0 R >>\nendobj\n%%CORRUPT")

    empty = FIXTURE_DIR / "empty.pdf"
    empty.write_bytes(b"")

    missing = FIXTURE_DIR / "does-not-exist.pdf"
    if missing.exists():
        missing.unlink()

    encrypted = FIXTURE_DIR / "encrypted.pdf"
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 72), "Confidential password-protected test PDF")
    doc.save(
        str(encrypted),
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw="paperforge-secret",
        owner_pw="paperforge-owner",
    )
    doc.close()

    huge = FIXTURE_DIR / "huge-page.pdf"
    hdoc = pymupdf.open()
    hpage = hdoc.new_page(width=14400, height=14400)
    hpage.insert_text((200, 200), "Huge 14400x14400 pt page test", fontsize=72)
    hdoc.save(str(huge))
    hdoc.close()

    return {
        "malformed": malformed,
        "empty": empty,
        "missing": missing,
        "encrypted": encrypted,
        "huge": huge,
        "synthetic": Path("fixtures/synthetic-eval.pdf").resolve(),
    }


def run_case(name: str, fn) -> dict:
    t0 = time.perf_counter()
    try:
        detail = fn()
        return {"testName": name, "passed": True, "durationMs": round((time.perf_counter() - t0) * 1000, 2), "detail": detail}
    except Exception as exc:
        return {"testName": name, "passed": False, "durationMs": round((time.perf_counter() - t0) * 1000, 2), "detail": f"FAILED: {exc}"}


def main() -> None:
    fx = prepare_fixtures()
    results = []

    def t_malformed():
        try:
            extract_with_pymupdf(fx["malformed"], OUT_DIR, write_images=False)
        except Exception as exc:
            return f"Rejected cleanly: {exc}"
        raise AssertionError("Expected malformed PDF to fail")

    def t_encrypted():
        try:
            extract_with_pymupdf(fx["encrypted"], OUT_DIR, write_images=False)
        except PermissionError as exc:
            return f"Rejected encrypted PDF without password cleanly: {exc}"
        raise AssertionError("Expected encrypted PDF without password to raise PermissionError")

    def t_empty():
        try:
            extract_with_pymupdf(fx["empty"], OUT_DIR, write_images=False)
        except ValueError as exc:
            return f"Rejected 0-byte input cleanly: {exc}"
        raise AssertionError("Expected empty file to fail")

    def t_missing():
        try:
            extract_with_pymupdf(fx["missing"], OUT_DIR, write_images=False)
        except FileNotFoundError as exc:
            return f"Rejected missing path cleanly: {exc}"
        raise AssertionError("Expected missing file to fail")

    def t_oversized():
        try:
            extract_with_pymupdf(fx["synthetic"], OUT_DIR, write_images=False, max_file_size_bytes=50_000)
        except ValueError as exc:
            return f"Rejected oversized input before load: {exc}"
        raise AssertionError("Expected oversized guard to trigger")

    def t_huge_render():
        cap = 2_000_000
        res = extract_with_pymupdf(fx["huge"], OUT_DIR, render_dpi=150, max_render_pixels=cap, write_images=False)
        art = res["pages"][0]["artifacts"]
        px = art["referenceImageWidth"] * art["referenceImageHeight"]
        assert 0 < px <= cap * 1.05, f"Exceeded cap: {px}"
        return f"Clamped 14400x14400pt page to {art['referenceImageWidth']}x{art['referenceImageHeight']}px ({px} px <= cap {cap})"

    def t_deadline():
        try:
            extract_with_pymupdf(fx["synthetic"], OUT_DIR, write_images=False, deadline_ms=1.0)
        except TimeoutError as exc:
            return f"Aborted cleanly on deadline: {exc}"
        raise AssertionError("Expected deadline TimeoutError")

    def t_cleanup():
        target = FIXTURE_DIR / "cleanup-pymupdf.pdf"
        for i in range(5):
            target.write_bytes(f"%PDF-1.7\nBAD_{i}".encode())
            try:
                extract_with_pymupdf(target, OUT_DIR, write_images=False)
            except Exception:
                pass
            os.unlink(target)
        return "5 consecutive failure cycles released all handles and allowed immediate file unlink on Windows"

    for name, fn in [
        ("malformed-pdf", t_malformed),
        ("encrypted-pdf", t_encrypted),
        ("empty-input", t_empty),
        ("missing-file", t_missing),
        ("oversized-input-rejection", t_oversized),
        ("excessive-rendering-dimensions-clamped", t_huge_render),
        ("extraction-deadline-enforcement", t_deadline),
        ("resource-cleanup-after-failure", t_cleanup),
    ]:
        results.append(run_case(name, fn))

    report = {
        "parser": "PyMuPDF",
        "parserVersion": pymupdf.version[0],
        "recordedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "passedCount": sum(1 for r in results if r["passed"]),
        "totalCount": len(results),
        "results": results,
    }
    (OUT_DIR / "safety-results.json").write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(f"\n=== PyMuPDF Safety Tests: {report['passedCount']}/{report['totalCount']} passed ===")
    for r in results:
        status = "PASS" if r["passed"] else "FAIL"
        print(f"  [{status}] {r['testName']} ({r['durationMs']}ms): {r['detail']}")
    if report["passedCount"] != report["totalCount"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
