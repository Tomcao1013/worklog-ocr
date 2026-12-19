import argparse
import asyncio
import json
import sys
import tempfile
from collections import Counter, defaultdict
from decimal import Decimal
from pathlib import Path
from typing import Any

from PIL import Image

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.core.config import settings
from app.core.seed import (
    DEFAULT_EMPLOYEES,
    DEFAULT_PIECE_RATES,
    DEFAULT_VOCABULARIES,
)
from app.services.ocr.mock import MockOCRProvider
from app.services.ocr.preprocess import preprocess_image
from app.services.ocr.vision_api import VisionAPIOCRProvider
from app.services.reconcile import (
    MasterAliasRule,
    MasterDataContext,
    MasterEmployee,
    MasterPieceRate,
    reconcile_extracted_sheet,
)

DEFAULT_GOLDEN_DIR = Path(__file__).resolve().parent / "golden"
DEFAULT_IMAGES_DIR = Path(__file__).resolve().parent / "images"
SUPPORTED_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp"}
QTY_TOLERANCE = 1e-6
PRICE_TOLERANCE = Decimal("0.0001")


def build_default_master_context() -> tuple[MasterDataContext, list[str]]:
    """Build MasterDataContext and L2 vocab hints from seed defaults."""
    employees_by_code = {
        emp_code: MasterEmployee(
            emp_code=emp_code, name=name, workshop=workshop, is_active=True
        )
        for emp_code, name, workshop in DEFAULT_EMPLOYEES
    }
    piece_rates = [
        MasterPieceRate(
            product_key=product_key,
            process_type=process_type,
            unit_price=unit_price,
            workshop=workshop,
            is_active=True,
        )
        for product_key, process_type, unit_price, workshop, _remark in DEFAULT_PIECE_RATES
    ]
    alias_rules: list[MasterAliasRule] = []
    hint_terms: list[str] = []
    for vocab_type, category, raw_pattern, canonical_value, priority in DEFAULT_VOCABULARIES:
        if vocab_type == "alias_rule" and canonical_value:
            alias_rules.append(
                MasterAliasRule(
                    raw_pattern=raw_pattern,
                    canonical_value=canonical_value,
                    priority=priority,
                    category=category,
                    is_active=True,
                )
            )
        elif vocab_type == "hint_term":
            hint_terms.append(raw_pattern)

    return (
        MasterDataContext(
            employees_by_code=employees_by_code,
            piece_rates=piece_rates,
            alias_rules=alias_rules,
        ),
        hint_terms,
    )


def _find_local_image(images_dir: Path, filename_hint: str) -> Path | None:
    if not images_dir.exists():
        return None
    exact = images_dir / filename_hint
    if exact.is_file():
        return exact
    target_stem = Path(filename_hint).stem.lower()
    for candidate in sorted(images_dir.iterdir()):
        if (
            candidate.is_file()
            and candidate.suffix.lower() in SUPPORTED_IMAGE_SUFFIXES
            and candidate.stem.lower() == target_stem
        ):
            return candidate
    return None


def _create_synthetic_image(dest_path: Path) -> Path:
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    img = Image.new("RGB", (1000, 1400), color=(255, 255, 255))
    img.save(dest_path, format="JPEG", quality=92)
    return dest_path


def _safe_rate(hits: int, total: int) -> float:
    return round(hits / total, 4) if total > 0 else 1.0


def _score_sheet(golden: dict[str, Any], reconciled: Any) -> dict[str, Any]:
    expected_sheet_no = golden["expected_sheet_no"]
    expected_main_price = golden.get("expected_main_price")
    expected_records: list[dict[str, Any]] = golden.get("expected_records", [])
    expected_sheet_flags: list[str] = golden.get("expected_sheet_flags", [])
    expected_record_flags: list[str] = golden.get("expected_record_flags", [])

    sheet_no_match = reconciled.sheet_no == expected_sheet_no
    main_price_match = True
    if expected_main_price is not None:
        main_price_match = reconciled.main_unit_price is not None and (
            abs(reconciled.main_unit_price - Decimal(str(expected_main_price))) <= PRICE_TOLERANCE
        )

    expected_keys = Counter(
        (str(r["staff_code"]), str(r["process_type"])) for r in expected_records
    )
    actual_keys = Counter(
        (str(r.staff_code), str(r.process_type)) for r in reconciled.records
    )
    emp_hits = sum((expected_keys & actual_keys).values())

    actual_by_key: dict[tuple[str, str], list[Any]] = defaultdict(list)
    for rec in reconciled.records:
        actual_by_key[(str(rec.staff_code), str(rec.process_type))].append(rec)

    qty_hits = 0
    price_hits = 0
    for exp in expected_records:
        key = (str(exp["staff_code"]), str(exp["process_type"]))
        bucket = actual_by_key.get(key)
        if not bucket:
            continue
        actual_rec = bucket.pop(0)
        exp_qty = exp.get("quantity")
        if (
            exp_qty is not None
            and actual_rec.quantity is not None
            and abs(actual_rec.quantity - float(exp_qty)) <= QTY_TOLERANCE
        ):
            qty_hits += 1
        exp_price = exp.get("unit_price")
        if (
            exp_price is not None
            and actual_rec.unit_price is not None
            and abs(actual_rec.unit_price - Decimal(str(exp_price))) <= PRICE_TOLERANCE
        ):
            price_hits += 1

    actual_sheet_flags = {f.code for f in reconciled.sheet_flags}
    actual_record_flags = {f.code for rec in reconciled.records for f in rec.flags}

    missing_sheet_flags = [f for f in expected_sheet_flags if f not in actual_sheet_flags]
    missing_record_flags = [f for f in expected_record_flags if f not in actual_record_flags]
    total_expected_flags = len(expected_sheet_flags) + len(expected_record_flags)
    flag_hits = total_expected_flags - len(missing_sheet_flags) - len(missing_record_flags)

    return {
        "expected_sheet_no": expected_sheet_no,
        "actual_sheet_no": reconciled.sheet_no,
        "sheet_no_match": sheet_no_match,
        "expected_main_price": expected_main_price,
        "actual_main_price": (
            float(reconciled.main_unit_price)
            if reconciled.main_unit_price is not None
            else None
        ),
        "main_price_match": main_price_match,
        "triage_status": reconciled.triage_status,
        "expected_records": len(expected_records),
        "actual_records": len(reconciled.records),
        "emp_hits": emp_hits,
        "qty_hits": qty_hits,
        "price_hits": price_hits,
        "flag_hits": flag_hits,
        "total_expected_flags": total_expected_flags,
        "emp_code_precision": _safe_rate(emp_hits, len(reconciled.records)),
        "emp_code_recall": _safe_rate(emp_hits, len(expected_records)),
        "quantity_exact_rate": _safe_rate(qty_hits, len(expected_records)),
        "price_exact_rate": _safe_rate(price_hits, len(expected_records)),
        "expected_flag_recall": _safe_rate(flag_hits, total_expected_flags),
        "missing_sheet_flags": missing_sheet_flags,
        "missing_record_flags": missing_record_flags,
    }


async def evaluate_golden_set(
    provider_name: str = "mock",
    images_dir: Path | None = None,
    golden_dir: Path | None = None,
) -> dict[str, Any]:
    """Run L1 -> L2 -> L3 over all golden JSON fixtures and compute accuracy metrics."""
    if provider_name == "mock":
        provider: MockOCRProvider | VisionAPIOCRProvider = MockOCRProvider(delay_seconds=0)
    elif provider_name == "vision_api":
        provider = VisionAPIOCRProvider()
    else:
        raise ValueError(f"Unsupported provider: {provider_name}")

    resolved_golden_dir = Path(golden_dir) if golden_dir is not None else DEFAULT_GOLDEN_DIR
    resolved_images_dir = Path(images_dir) if images_dir is not None else DEFAULT_IMAGES_DIR

    golden_files = sorted(resolved_golden_dir.glob("*.json"))
    if not golden_files:
        raise FileNotFoundError(f"No golden JSON files found in {resolved_golden_dir}")

    master_ctx, hint_terms = build_default_master_context()
    sheet_reports: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_path = Path(tmpdir)
        for golden_file in golden_files:
            golden = json.loads(golden_file.read_text(encoding="utf-8"))
            filename_hint = str(golden["filename_hint"])
            local_img = _find_local_image(resolved_images_dir, filename_hint)
            used_synthetic = False

            if local_img is not None:
                orig_path = local_img
            elif provider_name == "mock":
                orig_path = _create_synthetic_image(tmp_path / filename_hint)
                used_synthetic = True
            else:
                raise FileNotFoundError(
                    f"Missing local image for golden sample {golden_file.name} "
                    f"(expected '{filename_hint}' in {resolved_images_dir})"
                )

            proc_path = tmp_path / f"{Path(filename_hint).stem}_proc.jpg"
            preprocess_res = preprocess_image(
                orig_path, proc_path, max_edge=settings.OCR_IMAGE_MAX_EDGE
            )
            extracted, _meta = await provider.extract(proc_path, vocab_terms=hint_terms)

            if extracted.image_orientation_deg in {90, 180, 270}:
                preprocess_res = preprocess_image(
                    orig_path,
                    proc_path,
                    max_edge=settings.OCR_IMAGE_MAX_EDGE,
                    extra_rotate_cw=extracted.image_orientation_deg,
                )
                extracted, _meta = await provider.extract(proc_path, vocab_terms=hint_terms)

            reconciled = reconcile_extracted_sheet(
                extracted,
                master_ctx,
                preprocess_meta=preprocess_res.model_dump(),
                low_conf_threshold=settings.OCR_LOW_CONFIDENCE_THRESHOLD,
                default_unit=settings.OCR_DEFAULT_UNIT,
            )

            scored = _score_sheet(golden, reconciled)
            scored["golden_file"] = golden_file.name
            scored["image_source"] = "synthetic_mock" if used_synthetic else str(orig_path)
            sheet_reports.append(scored)

    total_sheets = len(sheet_reports)
    sheet_no_hits = sum(1 for s in sheet_reports if s["sheet_no_match"])
    total_expected_records = sum(s["expected_records"] for s in sheet_reports)
    total_actual_records = sum(s["actual_records"] for s in sheet_reports)
    total_emp_hits = sum(s["emp_hits"] for s in sheet_reports)
    total_qty_hits = sum(s["qty_hits"] for s in sheet_reports)
    total_price_hits = sum(s["price_hits"] for s in sheet_reports)
    total_flag_hits = sum(s["flag_hits"] for s in sheet_reports)
    total_expected_flags = sum(s["total_expected_flags"] for s in sheet_reports)

    return {
        "provider": provider_name,
        "total_sheets": total_sheets,
        "sheet_no_accuracy": _safe_rate(sheet_no_hits, total_sheets),
        "emp_code_precision": _safe_rate(total_emp_hits, total_actual_records),
        "emp_code_recall": _safe_rate(total_emp_hits, total_expected_records),
        "quantity_exact_rate": _safe_rate(total_qty_hits, total_expected_records),
        "price_exact_rate": _safe_rate(total_price_hits, total_expected_records),
        "expected_flag_recall": _safe_rate(total_flag_hits, total_expected_flags),
        "sheets": sheet_reports,
    }


def _fmt_pct(value: float) -> str:
    return f"{value * 100:6.1f}%"


def format_report_table(report: dict[str, Any]) -> str:
    header = (
        f"{'Sheet':<10} {'NoOK':>7} {'EmpP':>7} {'EmpR':>7} "
        f"{'QtyAcc':>7} {'PriceAcc':>8} {'FlagRec':>8}  {'Triage':<8}"
    )
    sep = "-" * len(header)
    lines = [
        f"Golden Set Evaluation Report (provider={report['provider']})",
        sep,
        header,
        sep,
    ]
    for s in report["sheets"]:
        no_ok = "YES" if s["sheet_no_match"] else "NO"
        lines.append(
            f"{s['expected_sheet_no']:<10} {no_ok:>7} {_fmt_pct(s['emp_code_precision'])} "
            f"{_fmt_pct(s['emp_code_recall'])} {_fmt_pct(s['quantity_exact_rate'])} "
            f"{_fmt_pct(s['price_exact_rate']):>8} {_fmt_pct(s['expected_flag_recall']):>8}  "
            f"{s['triage_status']:<8}"
        )
    overall_line = (
        f"{'OVERALL':<10} {_fmt_pct(report['sheet_no_accuracy']):>7} "
        f"{_fmt_pct(report['emp_code_precision'])} {_fmt_pct(report['emp_code_recall'])} "
        f"{_fmt_pct(report['quantity_exact_rate'])} "
        f"{_fmt_pct(report['price_exact_rate']):>8} "
        f"{_fmt_pct(report['expected_flag_recall']):>8}  "
        f"{report['total_sheets']} sheets"
    )
    lines.extend([sep, overall_line, sep])
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run offline Golden Set evaluation across L1 -> L2 -> L3."
    )
    parser.add_argument(
        "--provider",
        choices=["mock", "vision_api"],
        default="mock",
        help="OCR provider to evaluate (default: mock).",
    )
    parser.add_argument(
        "--images-dir",
        type=Path,
        default=DEFAULT_IMAGES_DIR,
        help="Directory containing local golden images (default: backend/eval/images).",
    )
    parser.add_argument(
        "--golden-dir",
        type=Path,
        default=DEFAULT_GOLDEN_DIR,
        help="Directory containing golden JSON fixtures (default: backend/eval/golden).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        dest="emit_json",
        help="Print JSON report in addition to the summary table.",
    )
    args = parser.parse_args(argv)

    report = asyncio.run(
        evaluate_golden_set(
            provider_name=args.provider,
            images_dir=args.images_dir,
            golden_dir=args.golden_dir,
        )
    )
    print(format_report_table(report))
    if args.emit_json:
        print()
        print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
