import re
from collections.abc import Sequence
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from app.services.ocr.schema import RedInkCandidate
from app.services.reconcile.types import FlagItem, MasterPieceRate, ProcessType

SHEET_NO_EXCLUDE_RE = re.compile(r"No\.?\s*\d{6,8}", re.IGNORECASE)
UNIT_OR_CJK_RE = re.compile(r"(cm|mm|克|支|条|码|股|米|[\u4e00-\u9fff])", re.IGNORECASE)
MAX_REASONABLE_PRICE = Decimal("50.0")
PRICE_TOLERANCE = Decimal("0.01")
_WS_RE = re.compile(r"\s+")


def clean_price_decimal(value: Decimal) -> Decimal:
    """Normalize price Decimal to 2dp when exact, otherwise up to 4dp."""
    q4 = value.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)
    q2 = value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
    return q2 if q4 == q2 else q4


def to_price_decimal(value: Decimal | float | str | None) -> Decimal | None:
    if value is None:
        return None
    try:
        dec = value if isinstance(value, Decimal) else Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    if not dec.is_finite():
        return None
    return clean_price_decimal(dec)


def normalize_label_ref(label: str) -> str:
    return _WS_RE.sub("", label or "").strip()


def filter_price_candidates(
    candidates: Sequence[RedInkCandidate],
    max_reasonable_price: float = 50.0,
) -> tuple[list[tuple[RedInkCandidate, Decimal]], list[FlagItem]]:
    """Filter red-ink candidates into valid unit prices plus suspicious flags."""
    valid: list[tuple[RedInkCandidate, Decimal]] = []
    flags: list[FlagItem] = []
    max_price = Decimal(str(max_reasonable_price))

    for cand in candidates:
        text = (cand.text_raw or "").strip()
        if SHEET_NO_EXCLUDE_RE.search(text):
            continue
        if UNIT_OR_CJK_RE.search(text):
            continue
        if cand.zone == "spec_or_other":
            continue

        price = to_price_decimal(cand.numeric_value)
        if price is None or price <= 0 or price > max_price:
            flags.append(
                FlagItem(
                    code="SUSPICIOUS_PRICE",
                    severity="warning",
                    field="main_unit_price" if cand.zone != "bottom_process" else "unit_price",
                    message=f"红字候选「{text}」数值异常（需 > 0 且 <= {max_price:g}），已排除",
                    meta={"text_raw": text, "numeric_value": cand.numeric_value, "zone": cand.zone},
                )
            )
            continue

        valid.append((cand, price))

    return valid, flags


def lookup_piece_rate(
    product_key: str | None,
    process_type: ProcessType | str,
    workshop: str,
    piece_rates: Sequence[MasterPieceRate],
) -> MasterPieceRate | None:
    """Lookup active piece rate preferring exact workshop then global ('')."""
    if not product_key:
        return None
    matching = [
        r
        for r in piece_rates
        if r.is_active and r.product_key == product_key and r.process_type == process_type
    ]
    if not matching:
        return None

    ws = (workshop or "").strip()
    if ws:
        for r in matching:
            if (r.workshop or "").strip() == ws:
                return r
    for r in matching:
        if not (r.workshop or "").strip():
            return r
    return None


def arbitrate_main_price(
    valid_candidates: Sequence[tuple[RedInkCandidate, Decimal]],
    normalized_product: str | None,
    piece_rates: Sequence[MasterPieceRate],
    workshop: str = "",
) -> tuple[Decimal | None, list[FlagItem]]:
    """Select the authoritative main processing unit price."""
    main_cands = [
        (cand, price)
        for cand, price in valid_candidates
        if cand.zone in ("header_or_title", "in_grid")
    ]

    if main_cands:
        distinct_prices = sorted({price for _, price in main_cands})
        if len(distinct_prices) == 1:
            return distinct_prices[0], []

        # Multiple distinct main prices: pick highest confidence
        best_cand, best_price = max(main_cands, key=lambda pair: pair[0].confidence or 0.0)
        return (
            best_price,
            [
                FlagItem(
                    code="MULTIPLE_MAIN_PRICES",
                    severity="warning",
                    field="main_unit_price",
                    message=f"提取到多个不同的主单价候选：{' / '.join(str(p) for p in distinct_prices)}，暂取 {best_price}",
                    suggested_value=float(best_price),
                    meta={
                        "candidates": [float(p) for p in distinct_prices],
                        "selected_text": best_cand.text_raw,
                    },
                )
            ],
        )

    # No red-ink main price candidate -> try master rate reference fallback
    rate = lookup_piece_rate(normalized_product, "main", workshop, piece_rates)
    if rate is not None:
        fallback_price = clean_price_decimal(rate.unit_price)
        return (
            fallback_price,
            [
                FlagItem(
                    code="PRICE_INFERRED_BY_PROCESS",
                    severity="warning",
                    field="main_unit_price",
                    message=f"未识别到主红字单价，已暂用工价库参考价 {fallback_price}，请核对原图",
                    suggested_value=float(fallback_price),
                )
            ],
        )

    return None, []


def _infer_candidate_process_type(cand: RedInkCandidate) -> ProcessType | None:
    hint_sources = [normalize_label_ref(ref) for ref in cand.linked_row_refs]
    hint_text = cand.location_hint or ""

    has_chemao = any(ref.endswith("车") for ref in hint_sources) or ("车毛" in hint_text)
    has_chengmao = any(ref.endswith(("称", "挑")) for ref in hint_sources) or (
        "称毛" in hint_text or "挑毛" in hint_text
    )

    if has_chemao and not has_chengmao:
        return "chemao"
    if has_chengmao and not has_chemao:
        return "chengmao"
    return None


def arbitrate_bottom_process_prices(
    valid_candidates: Sequence[tuple[RedInkCandidate, Decimal]],
    bottom_rows: Sequence[tuple[int, str, ProcessType]],
) -> tuple[dict[int, Decimal | None], list[FlagItem], dict[int, list[FlagItem]]]:
    """Assign bottom_process red-ink prices to rows.

    Returns (price_by_row_idx, sheet_flags, record_flags_by_row_idx).
    """
    bottom_cands = [(cand, price) for cand, price in valid_candidates if cand.zone == "bottom_process"]
    price_map: dict[int, Decimal | None] = {}
    sheet_flags: list[FlagItem] = []
    record_flags: dict[int, list[FlagItem]] = {}

    for row_idx, emp_label_raw, process_type in bottom_rows:
        norm_label = normalize_label_ref(emp_label_raw)

        # 1. Direct match via linked_row_refs (covers red brace groups)
        linked_matches = [
            (cand, price)
            for cand, price in bottom_cands
            if norm_label and norm_label in {normalize_label_ref(ref) for ref in cand.linked_row_refs}
        ]
        if linked_matches:
            distinct = sorted({price for _, price in linked_matches})
            if len(distinct) == 1:
                price_map[row_idx] = distinct[0]
            else:
                _, best_price = max(linked_matches, key=lambda pair: pair[0].confidence or 0.0)
                price_map[row_idx] = best_price
                record_flags.setdefault(row_idx, []).append(
                    FlagItem(
                        code="MULTIPLE_MAIN_PRICES",
                        severity="warning",
                        field="unit_price",
                        message=f"行 {emp_label_raw} 关联多个不同红字单价：{' / '.join(str(p) for p in distinct)}，暂取 {best_price}",
                        suggested_value=float(best_price),
                        meta={"candidates": [float(p) for p in distinct]},
                    )
                )
            continue

        # 2. Fallback: unique candidate inferred for the same process type
        inferred_cands = [
            (cand, price)
            for cand, price in bottom_cands
            if _infer_candidate_process_type(cand) == process_type
        ]
        distinct_inferred = sorted({price for _, price in inferred_cands})
        if len(distinct_inferred) == 1:
            price_map[row_idx] = distinct_inferred[0]
            record_flags.setdefault(row_idx, []).append(
                FlagItem(
                    code="PRICE_INFERRED_BY_PROCESS",
                    severity="warning",
                    field="unit_price",
                    message=f"行 {emp_label_raw} 未被大括号显式关联，已按工序推断单价 {distinct_inferred[0]}，请核对",
                    suggested_value=float(distinct_inferred[0]),
                )
            )
            continue

        price_map[row_idx] = None

    return price_map, sheet_flags, record_flags


def check_price_against_master(
    unit_price: Decimal | None,
    product_key: str | None,
    process_type: ProcessType | str,
    workshop: str,
    piece_rates: Sequence[MasterPieceRate],
    price_tolerance: float = 0.01,
) -> list[FlagItem]:
    """Cross-check an assigned unit price against master piece_rates."""
    if unit_price is None or unit_price <= 0:
        return []

    rate = lookup_piece_rate(product_key, process_type, workshop, piece_rates)
    if rate is None:
        label = product_key or "未归一品名"
        return [
            FlagItem(
                code="RATE_NOT_IN_MASTER",
                severity="warning",
                field="unit_price",
                message=f"工价库未找到「{label} / {process_type}」的标准单价",
                meta={"product_key": product_key, "process_type": process_type},
            )
        ]

    master_price = clean_price_decimal(rate.unit_price)
    actual_price = clean_price_decimal(unit_price)
    tol = Decimal(str(price_tolerance))
    if abs(actual_price - master_price) > tol:
        return [
            FlagItem(
                code="PRICE_CONFLICT",
                severity="warning",
                field="unit_price",
                message=f"单价 {actual_price} 与工价库标准价 {master_price} 不一致",
                suggested_value=float(master_price),
                meta={"master_price": float(master_price), "actual_price": float(actual_price)},
            )
        ]

    return []
