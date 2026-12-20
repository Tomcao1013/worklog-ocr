import math
from collections.abc import Sequence
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation

from app.services.ocr.schema import DailyCellExtraction, TextValueField
from app.services.reconcile.types import (
    EditableDailyCellInput,
    FlagItem,
    QuantitySource,
    ReconciledDailyCell,
    ReconciledRecord,
)

QTY_TOLERANCE = 0.01


def compute_amount(
    quantity: float | Decimal | None,
    unit_price: Decimal | float | None,
) -> Decimal | None:
    """Strictly compute amount using Decimal ROUND_HALF_UP to 2 decimal places."""
    if quantity is None or unit_price is None:
        return None
    if isinstance(quantity, float) and not math.isfinite(quantity):
        return None
    if isinstance(unit_price, float) and not math.isfinite(unit_price):
        return None
    try:
        qty_dec = quantity if isinstance(quantity, Decimal) else Decimal(str(quantity))
        price_dec = unit_price if isinstance(unit_price, Decimal) else Decimal(str(unit_price))
    except (InvalidOperation, ValueError):
        return None
    if not qty_dec.is_finite() or not price_dec.is_finite():
        return None
    return (qty_dec * price_dec).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


def sum_valid_daily_cells(
    daily_cells: Sequence[DailyCellExtraction | ReconciledDailyCell | EditableDailyCellInput],
) -> tuple[float, int]:
    """Sum non-red-ink, finite numeric daily cells using Decimal accumulation."""
    total = Decimal(0)
    valid_count = 0
    for cell in daily_cells:
        if cell.is_red_ink:
            continue
        if cell.value is None or not math.isfinite(cell.value):
            continue
        total += Decimal(str(cell.value))
        valid_count += 1
    return float(total), valid_count


def resolve_authoritative_quantity(
    row_total: TextValueField | None,
    daily_cells: Sequence[DailyCellExtraction | ReconciledDailyCell | EditableDailyCellInput],
    qty_tolerance: float = 0.01,
) -> tuple[float | None, QuantitySource, list[FlagItem]]:
    """Determine authoritative row quantity and check row-level arithmetic."""
    daily_sum, valid_count = sum_valid_daily_cells(daily_cells)
    flags: list[FlagItem] = []

    if row_total is not None and row_total.value is not None:
        qty = float(row_total.value)
        if not math.isfinite(qty) or qty < 0:
            flags.append(
                FlagItem(
                    code="INVALID_QUANTITY",
                    severity="error",
                    field="quantity",
                    message=f"数量必须为非负数值（当前：{row_total.value}）",
                )
            )
            return qty, "row_total", flags

        if valid_count > 0 and abs(daily_sum - qty) > qty_tolerance:
            flags.append(
                FlagItem(
                    code="ROW_SUM_MISMATCH",
                    severity="warning",
                    field="quantity",
                    message=f"日格求和（{daily_sum:g}）与行合计（{qty:g}）不一致，差值 {daily_sum - qty:g}",
                    meta={"daily_sum": daily_sum, "row_total": qty, "diff": round(daily_sum - qty, 4)},
                )
            )
        return qty, "row_total", flags

    if valid_count > 0 and daily_sum > 0:
        # A single daily cell is the row total by definition; only multi-day rows need one.
        if valid_count > 1:
            flags.append(
                FlagItem(
                    code="MISSING_ROW_TOTAL",
                    severity="warning",
                    field="quantity",
                    message=f"合计列缺失，已用日格求和（{daily_sum:g}）兜底",
                    meta={"daily_sum": daily_sum},
                )
            )
        return daily_sum, "daily_sum_fallback", flags

    flags.append(
        FlagItem(
            code="MISSING_QUANTITY",
            severity="error",
            field="quantity",
            message="数量缺失（无合计且无有效日格产量）",
        )
    )
    return None, "row_total", flags


def validate_quantity_and_price(
    quantity: float | None,
    unit_price: Decimal | None,
    *,
    check_quantity: bool = True,
) -> list[FlagItem]:
    flags: list[FlagItem] = []
    if check_quantity:
        if quantity is None:
            flags.append(
                FlagItem(
                    code="MISSING_QUANTITY",
                    severity="error",
                    field="quantity",
                    message="数量不能为空",
                )
            )
        elif not math.isfinite(quantity) or quantity < 0:
            flags.append(
                FlagItem(
                    code="INVALID_QUANTITY",
                    severity="error",
                    field="quantity",
                    message=f"数量必须为非负数值（当前：{quantity}）",
                )
            )

    if unit_price is None:
        flags.append(
            FlagItem(
                code="MISSING_UNIT_PRICE",
                severity="error",
                field="unit_price",
                message="单价不能为空",
            )
        )
    elif unit_price <= 0:
        flags.append(
            FlagItem(
                code="INVALID_UNIT_PRICE",
                severity="error",
                field="unit_price",
                message=f"单价必须大于 0（当前：{unit_price}）",
            )
        )

    return flags


def _sum_quantities(records: Sequence[ReconciledRecord]) -> float | None:
    vals = [Decimal(str(r.quantity)) for r in records if r.quantity is not None and math.isfinite(r.quantity)]
    if not vals:
        return None
    return float(sum(vals, Decimal(0)))


def _is_single_day(records: Sequence[ReconciledRecord]) -> bool:
    """True when no upper row has more than one valid daily cell (single-day photo)."""
    return all(
        sum_valid_daily_cells(r.daily_cells)[1] <= 1
        for r in records
        if r.section == "upper_main"
    )


def check_sheet_arithmetic(
    records: Sequence[ReconciledRecord],
    upper_grand_total: float | None,
    qty_tolerance: float = 0.01,
) -> tuple[dict[str, float | None], list[FlagItem]]:
    """Run sheet-level grand total and cross-process consistency checks."""
    upper_sum = _sum_quantities([r for r in records if r.section == "upper_main"])
    main_sum = _sum_quantities([r for r in records if r.process_type == "main"])
    chemao_sum = _sum_quantities([r for r in records if r.process_type == "chemao"])
    chengmao_sum = _sum_quantities([r for r in records if r.process_type == "chengmao"])

    process_sums: dict[str, float | None] = {
        "upper_sum": upper_sum,
        "main_sum": main_sum,
        "chemao_sum": chemao_sum,
        "chengmao_sum": chengmao_sum,
    }
    flags: list[FlagItem] = []

    if upper_grand_total is not None and upper_sum is not None:
        if abs(upper_sum - upper_grand_total) > qty_tolerance:
            flags.append(
                FlagItem(
                    code="GRAND_TOTAL_MISMATCH",
                    severity="warning",
                    field="upper_grand_total",
                    message=(
                        f"上表逐行合计之和（{upper_sum:g}）与底部总计（{upper_grand_total:g}）"
                        f"不一致，差值 {upper_sum - upper_grand_total:g}"
                    ),
                    meta={
                        "upper_sum": upper_sum,
                        "upper_grand_total": upper_grand_total,
                        "diff": round(upper_sum - upper_grand_total, 4),
                    },
                )
            )
    elif upper_grand_total is None and not _is_single_day(records):
        flags.append(
            FlagItem(
                code="GRAND_TOTAL_MISSING",
                severity="info",
                field="upper_grand_total",
                message="未识别到底部总计栏，已跳过表内总计核对",
            )
        )

    present_sums = [s for s in (main_sum, chemao_sum, chengmao_sum) if s is not None]
    if len(present_sums) >= 2 and any(
        abs(s - present_sums[0]) > qty_tolerance for s in present_sums[1:]
    ):
        parts = []
        if main_sum is not None:
            parts.append(f"主加工 {main_sum:g}")
        if chemao_sum is not None:
            parts.append(f"车毛 {chemao_sum:g}")
        if chengmao_sum is not None:
            parts.append(f"称毛 {chengmao_sum:g}")
        flags.append(
            FlagItem(
                code="CROSS_PROCESS_DIFF",
                severity="warning",
                field="process_sums",
                message=f"跨工序合计存在差异：{' / '.join(parts)}",
                meta={
                    "main_sum": main_sum,
                    "chemao_sum": chemao_sum,
                    "chengmao_sum": chengmao_sum,
                },
            )
        )

    return process_sums, flags
