import csv
import io
from collections import defaultdict
from decimal import ROUND_HALF_UP, Decimal
from urllib.parse import quote

import openpyxl
from fastapi.responses import StreamingResponse
from openpyxl.styles import Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

from app.models import Submission, SubmissionImage, WorkRecord
from app.services.reconcile.employee_matcher import PROCESS_DISPLAY_NAMES
from app.services.validation import parse_json_list, parse_ocr_snapshot

DETAIL_HEADERS = [
    "提交单号",
    "单号",
    "工号",
    "姓名",
    "车间",
    "品名/工序",
    "规格",
    "数量",
    "单位",
    "单价",
    "金额",
    "备注",
    "异常与修正留痕",
    "上传人",
    "审核人",
]

EMPLOYEE_SUMMARY_HEADERS = [
    "工号",
    "姓名",
    "车间",
    "单据数",
    "总数量",
    "总金额",
]

PRODUCT_PRICE_SUMMARY_HEADERS = [
    "品名/工序",
    "单价",
    "总数量",
    "总金额",
]

_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_QTY_ZERO = Decimal(0)
_AMT_QUANT = Decimal("0.01")
_PRICE_QUANT = Decimal("0.0001")

_SUBTOTAL_FONT = Font(bold=True)
_SUBTOTAL_FILL = PatternFill(fill_type="solid", start_color="F1F5F9", end_color="F1F5F9")
_SUBTOTAL_BORDER = Border(
    top=Side(style="thin", color="CBD5E1"),
    bottom=Side(style="thin", color="CBD5E1"),
)

_TOTAL_FONT = Font(bold=True)
_TOTAL_FILL = PatternFill(fill_type="solid", start_color="E2E8F0", end_color="E2E8F0")
_TOTAL_BORDER = Border(
    top=Side(style="thin", color="94A3B8"),
    bottom=Side(style="double", color="64748B"),
)

CategoryKey = tuple[str, str, Decimal | None, str]


def _safe_excel_text(value: object) -> str:
    if value is None:
        return ""
    text = str(value)
    if text and text[0] in _FORMULA_PREFIXES:
        return f"'{text}"
    return text


def _to_decimal(value: Decimal | float | None) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def _record_product_label(rec: WorkRecord, img: SubmissionImage | None) -> str:
    spec = (rec.product_spec or "").strip()
    if spec:
        return spec
    if rec.process_type in PROCESS_DISPLAY_NAMES:
        return PROCESS_DISPLAY_NAMES[rec.process_type]  # type: ignore[index]
    if img and (img.normalized_product or "").strip():
        return img.normalized_product.strip()
    return "主加工"


def _record_spec_detail(img: SubmissionImage | None) -> str:
    if img is None:
        return ""
    return (
        (img.price_field_text_raw or "").strip()
        or (img.product_name_raw or "").strip()
        or (img.normalized_product or "").strip()
        or ""
    )


def _format_audit_trace(rec: WorkRecord) -> str:
    parts: list[str] = []
    snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
    if snap is None and rec.is_manually_edited:
        parts.append("手工新增")
    elif rec.is_manually_edited:
        parts.append("人工修正")
    if rec.is_altered:
        parts.append("涂改")
    if rec.quantity_source == "daily_sum_fallback":
        parts.append("日格求和兜底")

    resolved_set = {str(c) for c in parse_json_list(rec.resolved_flags_json)}
    flag_codes: list[str] = []
    for item in parse_json_list(rec.flags_json):
        if not isinstance(item, dict):
            continue
        code = str(item.get("code") or "")
        severity = str(item.get("severity") or "")
        if severity in {"error", "warning"} and code:
            if code in resolved_set or item.get("resolved"):
                flag_codes.append(f"{code}(已确认)")
            else:
                flag_codes.append(code)
    if flag_codes:
        parts.append("旗标:" + ",".join(dict.fromkeys(flag_codes)))

    return "；".join(parts)


def _collect_rows(submissions: list[Submission]):
    """Build detail rows, per-submission category groups, and exact Decimal aggregates."""
    detail_rows: list[list[object]] = []
    detail_groups: list[tuple[CategoryKey, list[list[object]]]] = []
    emp_groups: dict[tuple[str, str, str], dict[str, object]] = {}
    pp_groups: dict[tuple[str, Decimal | None], dict[str, Decimal]] = defaultdict(
        lambda: {"qty": _QTY_ZERO, "amount": _QTY_ZERO}
    )

    for sub in submissions:
        img_map = {img.id: img for img in sub.images}
        uploader_name = sub.uploader.display_name if sub.uploader else ""
        reviewer_name = sub.reviewer.display_name if sub.reviewer else ""
        sub_groups: dict[CategoryKey, list[list[object]]] = {}

        for rec in sub.records:
            img = img_map.get(rec.image_id) if rec.image_id is not None else None
            sheet_no = (img.sheet_no or "").strip() if img else ""
            product_label = _record_product_label(rec, img)
            spec_detail = _record_spec_detail(img)
            unit_str = (rec.unit or "").strip()

            qty_dec = _to_decimal(rec.quantity)
            price_dec = _to_decimal(rec.unit_price)
            norm_price = price_dec.quantize(_PRICE_QUANT) if price_dec is not None else None
            amount_dec = _to_decimal(rec.amount)
            if amount_dec is None and qty_dec is not None and norm_price is not None:
                amount_dec = (qty_dec * norm_price).quantize(_AMT_QUANT, rounding=ROUND_HALF_UP)

            row_vals: list[object] = [
                _safe_excel_text(sub.submission_no),
                _safe_excel_text(sheet_no),
                _safe_excel_text(rec.staff_code),
                _safe_excel_text(rec.staff_name),
                _safe_excel_text(rec.workshop),
                _safe_excel_text(product_label),
                _safe_excel_text(spec_detail),
                None if qty_dec is None else qty_dec,
                _safe_excel_text(unit_str),
                None if norm_price is None else norm_price,
                None if amount_dec is None else amount_dec,
                _safe_excel_text(rec.note or ""),
                _safe_excel_text(_format_audit_trace(rec)),
                _safe_excel_text(uploader_name),
                _safe_excel_text(reviewer_name),
            ]
            detail_rows.append(row_vals)

            cat_key: CategoryKey = (product_label, spec_detail, norm_price, unit_str)
            sub_groups.setdefault(cat_key, []).append(row_vals)

            # Sheet 2: aggregate by (staff_code, staff_name, workshop)
            emp_key = (
                (rec.staff_code or "").strip(),
                (rec.staff_name or "").strip(),
                (rec.workshop or "").strip(),
            )
            bucket = emp_groups.get(emp_key)
            if bucket is None:
                bucket = {"sheets": set(), "qty": _QTY_ZERO, "amount": _QTY_ZERO}
                emp_groups[emp_key] = bucket
            sheet_ident = (sub.id, img.id) if img is not None else (sub.id, f"noimg:{sheet_no}")
            bucket["sheets"].add(sheet_ident)  # type: ignore[union-attr]
            if qty_dec is not None:
                bucket["qty"] = bucket["qty"] + qty_dec  # type: ignore[operator]
            if amount_dec is not None:
                bucket["amount"] = bucket["amount"] + amount_dec  # type: ignore[operator]

            # Sheet 3: aggregate STRICTLY by (product_label, normalized_unit_price)
            pp_key = (product_label, norm_price)
            if qty_dec is not None:
                pp_groups[pp_key]["qty"] += qty_dec
            if amount_dec is not None:
                pp_groups[pp_key]["amount"] += amount_dec

        detail_groups.extend(sub_groups.items())

    emp_rows: list[list[object]] = []
    for (staff_code, staff_name, workshop), bucket in sorted(
        emp_groups.items(), key=lambda kv: (kv[0][0], kv[0][1], kv[0][2])
    ):
        sheets_set = bucket["sheets"]
        qty_total: Decimal = bucket["qty"]  # type: ignore[assignment]
        amt_total: Decimal = bucket["amount"]  # type: ignore[assignment]
        emp_rows.append(
            [
                _safe_excel_text(staff_code),
                _safe_excel_text(staff_name),
                _safe_excel_text(workshop),
                len(sheets_set),  # type: ignore[arg-type]
                qty_total,
                amt_total.quantize(_AMT_QUANT, rounding=ROUND_HALF_UP),
            ]
        )

    pp_rows: list[list[object]] = []
    for (product_label, norm_price), totals in sorted(
        pp_groups.items(),
        key=lambda kv: (kv[0][0], Decimal(-1) if kv[0][1] is None else kv[0][1]),
    ):
        pp_rows.append(
            [
                _safe_excel_text(product_label),
                None if norm_price is None else norm_price,
                totals["qty"],
                totals["amount"].quantize(_AMT_QUANT, rounding=ROUND_HALF_UP),
            ]
        )

    return detail_rows, detail_groups, emp_rows, pp_rows


def _display_width(value: object) -> int:
    if value is None:
        return 0
    text = str(value)
    width = 0
    for ch in text:
        width += 2 if ord(ch) > 127 else 1
    return width


def _autosize_columns(ws, col_count: int) -> None:
    max_widths = [0] * col_count
    for row in ws.iter_rows(min_row=1, max_row=ws.max_row, max_col=col_count, values_only=True):
        for idx, val in enumerate(row):
            max_widths[idx] = max(max_widths[idx], _display_width(val))
    for col_idx, max_w in enumerate(max_widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max(max_w + 3, 10), 42)


def _style_summary_row(
    ws,
    row_idx: int,
    col_count: int,
    font: Font,
    fill: PatternFill,
    border: Border,
    numeric_formats: dict[int, str],
) -> None:
    for col_idx in range(1, col_count + 1):
        cell = ws.cell(row=row_idx, column=col_idx)
        cell.font = font
        cell.fill = fill
        cell.border = border
        fmt = numeric_formats.get(col_idx)
        if fmt and cell.value is not None:
            cell.number_format = fmt


def _write_detail_sheet(
    ws,
    headers: list[str],
    detail_groups: list[tuple[CategoryKey, list[list[object]]]],
    numeric_formats: dict[int, str],
) -> None:
    col_count = len(headers)
    bold_font = Font(bold=True)
    ws.append(headers)
    for col_idx in range(1, col_count + 1):
        ws.cell(row=1, column=col_idx).font = bold_font

    subtotal_row_indices: list[int] = []
    total_detail_count = 0
    non_empty_units: set[str] = set()

    for (product_label, spec_detail, norm_price, unit_str), group_rows in detail_groups:
        start_row = ws.max_row + 1
        for row in group_rows:
            ws.append(row)
            cur_row = ws.max_row
            for col_idx, fmt in numeric_formats.items():
                cell = ws.cell(row=cur_row, column=col_idx)
                if cell.value is not None:
                    cell.number_format = fmt
            total_detail_count += 1
            if unit_str:
                non_empty_units.add(unit_str)
        end_row = ws.max_row

        subtotal_row: list[object] = [None] * col_count
        subtotal_row[5] = f"【小计】{product_label}（{len(group_rows)}条）"
        subtotal_row[6] = _safe_excel_text(spec_detail)
        subtotal_row[7] = f"=SUM(H{start_row}:H{end_row})"
        subtotal_row[8] = _safe_excel_text(unit_str)
        subtotal_row[9] = norm_price
        subtotal_row[10] = f"=SUM(K{start_row}:K{end_row})"
        ws.append(subtotal_row)
        sub_row_idx = ws.max_row
        subtotal_row_indices.append(sub_row_idx)
        _style_summary_row(
            ws,
            sub_row_idx,
            col_count,
            _SUBTOTAL_FONT,
            _SUBTOTAL_FILL,
            _SUBTOTAL_BORDER,
            numeric_formats,
        )

    if total_detail_count > 0:
        common_unit = next(iter(non_empty_units)) if len(non_empty_units) == 1 else ""
        qty_refs = ",".join(f"H{r}" for r in subtotal_row_indices)
        amt_refs = ",".join(f"K{r}" for r in subtotal_row_indices)
        total_row: list[object] = [None] * col_count
        total_row[5] = f"【总计】（共{total_detail_count}条）"
        total_row[7] = f"=SUM({qty_refs})"
        total_row[8] = _safe_excel_text(common_unit)
        total_row[10] = f"=SUM({amt_refs})"
        ws.append(total_row)
        _style_summary_row(
            ws,
            ws.max_row,
            col_count,
            _TOTAL_FONT,
            _TOTAL_FILL,
            _TOTAL_BORDER,
            {8: "0.##", 11: "0.00"},
        )

    _autosize_columns(ws, col_count)


def _write_sheet(
    ws,
    headers: list[str],
    rows: list[list[object]],
    numeric_formats: dict[int, str],
    total_sum_cols: list[int] | None = None,
) -> None:
    col_count = len(headers)
    bold_font = Font(bold=True)
    ws.append(headers)
    for col_idx in range(1, col_count + 1):
        ws.cell(row=1, column=col_idx).font = bold_font

    for row in rows:
        ws.append(row)
        cur_row = ws.max_row
        for col_idx, fmt in numeric_formats.items():
            cell = ws.cell(row=cur_row, column=col_idx)
            if cell.value is not None:
                cell.number_format = fmt

    if total_sum_cols and len(rows) > 0:
        last_data_row = ws.max_row
        total_row: list[object] = [None] * col_count
        total_row[0] = "【总计】"
        for col_idx in total_sum_cols:
            col_letter = get_column_letter(col_idx)
            total_row[col_idx - 1] = f"=SUM({col_letter}2:{col_letter}{last_data_row})"
        ws.append(total_row)
        _style_summary_row(
            ws,
            ws.max_row,
            col_count,
            _TOTAL_FONT,
            _TOTAL_FILL,
            _TOTAL_BORDER,
            {col_idx: numeric_formats[col_idx] for col_idx in total_sum_cols if col_idx in numeric_formats},
        )

    _autosize_columns(ws, col_count)


def _content_disposition(filename: str) -> str:
    encoded = quote(filename)
    return f"attachment; filename=\"{encoded}\"; filename*=UTF-8''{encoded}"


def build_xlsx_response(submissions: list[Submission], filename: str) -> StreamingResponse:
    _, detail_groups, emp_rows, pp_rows = _collect_rows(submissions)
    wb = openpyxl.Workbook()

    ws_detail = wb.active
    ws_detail.title = "工资明细"
    _write_detail_sheet(
        ws_detail,
        DETAIL_HEADERS,
        detail_groups,
        numeric_formats={8: "0.##", 10: "0.00##", 11: "0.00"},
    )

    ws_emp = wb.create_sheet(title="按员工汇总")
    _write_sheet(
        ws_emp,
        EMPLOYEE_SUMMARY_HEADERS,
        emp_rows,
        numeric_formats={4: "0", 5: "0.##", 6: "0.00"},
        total_sum_cols=[5, 6],
    )

    ws_pp = wb.create_sheet(title="按品名与单价汇总")
    _write_sheet(
        ws_pp,
        PRODUCT_PRICE_SUMMARY_HEADERS,
        pp_rows,
        numeric_formats={2: "0.00##", 3: "0.##", 4: "0.00"},
        total_sum_cols=[3, 4],
    )

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": _content_disposition(filename)},
    )


def _format_decimal_csv(value: object) -> str:
    if value is None:
        return ""
    if isinstance(value, Decimal):
        normalized = value.normalize()
        text = format(normalized, "f")
        return "0" if text == "-0" else text
    return str(value)


def build_csv_response(submissions: list[Submission], filename: str) -> StreamingResponse:
    detail_rows, _, _, _ = _collect_rows(submissions)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(DETAIL_HEADERS)
    for row in detail_rows:
        writer.writerow([_format_decimal_csv(v) if isinstance(v, Decimal) else v for v in row])

    content = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return StreamingResponse(
        iter([content]),
        media_type="text/csv; charset=utf-8-sig",
        headers={"Content-Disposition": _content_disposition(filename)},
    )
