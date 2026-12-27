import csv
import io
import re
from collections import defaultdict
from datetime import UTC, datetime
from decimal import ROUND_HALF_UP, Decimal, InvalidOperation
from urllib.parse import quote

import openpyxl
from fastapi import HTTPException
from fastapi.responses import StreamingResponse
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import Submission, SubmissionImage, WorkRecord
from app.services.reconcile.employee_matcher import PROCESS_DISPLAY_NAMES
from app.services.serializers import submission_export_stats_subquery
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
    "工作日期",
    "审核状态",
    "审核时间",
]

RAW_HEADERS = ["品名" if name == "品名/工序" else name for name in DETAIL_HEADERS] + ["工序"]
AUDIT_HEADERS = ["单号", "工作日期", "工号", "姓名", "变动类型", "原始识别值 → 当前值", "说明", "提交单号"]

EMPLOYEE_SUMMARY_HEADERS = [
    "工号",
    "姓名",
    "车间",
    "单据数",
    "总数量",
    "总金额",
    "说明",
]

PRODUCT_PRICE_SUMMARY_HEADERS = [
    "品名/工序",
    "单价",
    "总数量",
    "总金额",
    "单位",
    "工序",
]

_STATUS = {"approved": "已审核", "pending_review": "待审核", "draft": "草稿", "rejected": "已退回"}
_FLAGS = {
    "ROW_SUM_MISMATCH": "日格与纸面不符", "PRICE_CONFLICT": "单价冲突",
    "UNKNOWN_EMP_ID": "工号不在花名册中", "LOW_CONFIDENCE": "识别把握不足",
    "ALTERED_HANDWRITING": "纸面有涂改", "CROSS_PROCESS_DIFF": "工序间数量不符",
    "DATE_SEQ_ANOMALY": "日期顺序异常", "DUPLICATE_ENTRY": "疑似重复记录",
    "DUPLICATE_SHEET_NO": "纸面单号重复", "GRAND_TOTAL_MISMATCH": "纸面总计不符",
    "GRAND_TOTAL_MISSING": "纸面总计缺失", "INVALID_EMP_LABEL": "工号格式异常",
    "INVALID_QUANTITY": "数量无效", "INVALID_UNIT_PRICE": "单价无效",
    "LOW_RESOLUTION": "图片不清晰", "MISSING_QUANTITY": "缺少数量",
    "MISSING_ROW_TOTAL": "缺少行合计", "MISSING_SHEET_NO": "缺少纸面单号",
    "MISSING_UNIT_PRICE": "缺少单价", "MULTIPLE_MAIN_PRICES": "主工序有多种单价",
    "OCR_FAILED": "识别失败", "PARSE_ERROR": "识别结果无法解析",
    "PRICE_INFERRED_BY_PROCESS": "按工序推算单价", "RATE_NOT_IN_MASTER": "工价库未收录",
    "SPEC_UNRESOLVED": "规格未确定", "SUSPICIOUS_PRICE": "单价异常",
    "WORKLOAD_HIGH_WARNING": "工作量偏高",
}
_FLAG_PATTERN = re.compile(r"(?<![A-Z0-9_])(?:" + "|".join(_FLAGS) + r")(?![A-Z0-9_])")


def _translate_flags(text: str) -> str:
    return _FLAG_PATTERN.sub(lambda m: _FLAGS[m[0]], text)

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


def _audit_value(field: str, value: object) -> str:
    if value is None or value == "":
        return "空"
    text = str(value)
    if field in {"quantity", "unit_price"}:
        try:
            return _format_decimal(Decimal(text))
        except InvalidOperation:
            return text  # Preserve unreadable original handwriting rather than losing the export.
    if field == "process_type":
        return {"main": "主加工", **PROCESS_DISPLAY_NAMES}.get(text, text)
    return text


def _flag_notes(flags_json: str | None, resolved_json: str | None) -> dict[str, list[str]]:
    states = {str(code): True for code in parse_json_list(resolved_json) if code}
    for item in parse_json_list(flags_json):
        if isinstance(item, dict) and item.get("code"):
            code = str(item["code"])
            states[code] = states.get(code, False) or bool(item.get("resolved"))
    notes: dict[str, list[str]] = {}
    for code, confirmed in states.items():
        kind = "异常已确认" if confirmed else "待确认风险"
        notes.setdefault(kind, []).append(_FLAGS.get(code, "其他异常，请核对原单"))
    return notes


def _format_audit_trace(rec: WorkRecord) -> tuple[str, str, dict[str, list[str]]]:
    parts: list[str] = []
    notes = _flag_notes(rec.flags_json, rec.resolved_flags_json)
    snap = parse_ocr_snapshot(rec.ocr_snapshot_json)
    if snap is None and rec.is_manually_edited:
        parts.append("手工新增")
        notes["手工新增"] = ["此行由人工补录，没有原始识别值"]
    if snap is not None:
        for field, label in (
            ("staff_code", "工号"), ("staff_name", "姓名"), ("process_type", "工序"),
            ("product_spec", "品名规格"), ("quantity", "数量"), ("unit", "单位"),
            ("unit_price", "单价"),
        ):
            if field not in snap:
                continue
            before = _audit_value(field, snap[field])
            after = _audit_value(field, getattr(rec, field))
            if before != after:
                parts.append(f"{label} {before}→{after}")
        if rec.is_manually_edited or parts:
            notes["人工修改"] = ["已人工修正，请核对原单"]
            if not parts:
                parts.append("人工修正")
    comparison = "；".join(parts)
    if rec.is_altered:
        parts.append("涂改")
        if not any("纸面有涂改" in values for values in notes.values()):
            notes.setdefault("待确认风险", []).append("纸面有涂改")
    if rec.quantity_source == "daily_sum_fallback":
        parts.append("日格求和兜底")
        if not any("缺少行合计" in values for values in notes.values()):
            notes.setdefault("待确认风险", []).append("未读到纸面合计，数量按每日记录相加")
    if notes and comparison in {"", "手工新增", "人工修正"}:
        original = "无原始识别值" if snap is None else "未发现字段差异"
        comparison = (f"{original} → 数量 {_audit_value('quantity', rec.quantity)}{rec.unit or ''}，"
                      f"单价 {_audit_value('unit_price', rec.unit_price)}")

    flags = [note + ("，已确认" if kind == "异常已确认" else "")
             for kind, values in notes.items() if kind in {"异常已确认", "待确认风险"}
             for note in values]
    trace = "；".join(parts)
    if flags:
        trace += "（" + "；".join(dict.fromkeys(flags)) + "）"
    return _translate_flags(trace), _translate_flags(comparison), notes


def _collect_rows(submissions: list[Submission]):
    """Build detail rows, per-submission category groups, and exact Decimal aggregates."""
    total_amount = Decimal(0)
    detail_rows: list[list[object]] = []
    detail_groups: list[tuple[CategoryKey, list[list[object]]]] = []
    audit_rows: list[list[object]] = []
    emp_groups: dict[tuple[str, str], dict[str, object]] = {}
    pp_groups: dict[tuple[str, Decimal | None, str, str], dict[str, Decimal]] = defaultdict(
        lambda: {"qty": _QTY_ZERO, "amount": _QTY_ZERO}
    )

    for sub in submissions:
        img_map = {img.id: img for img in sub.images}
        uploader_name = sub.uploader.display_name if sub.uploader else ""
        reviewer_name = sub.reviewer.display_name if sub.reviewer else ""
        reviewed = sub.reviewed_at
        if reviewed is not None:
            if reviewed.tzinfo is None:
                reviewed = reviewed.replace(tzinfo=UTC)
            reviewed = reviewed.astimezone().replace(tzinfo=None)
        sub_groups: dict[CategoryKey, list[list[object]]] = {}

        for image in sub.images:
            sheet_notes = _flag_notes(image.sheet_flags_json, image.resolved_sheet_flags_json)
            for kind, notes in sheet_notes.items():
                audit_rows.append([_safe_excel_text(image.sheet_no), sub.work_date, None, None, kind,
                                   "整张单据，不涉及单行改值", "；".join(dict.fromkeys(notes)),
                                   _safe_excel_text(sub.submission_no)])

        for rec in sub.records:
            img = img_map.get(rec.image_id) if rec.image_id is not None else None
            sheet_no = (img.sheet_no or "").strip() if img else ""
            product_label = _record_product_label(rec, img)
            spec_detail = _record_spec_detail(img)
            unit_str = (rec.unit or "").strip()

            qty_dec = _to_decimal(rec.quantity)
            price_dec = _to_decimal(rec.unit_price)
            norm_price = price_dec.quantize(_PRICE_QUANT, rounding=ROUND_HALF_UP) if price_dec is not None else None
            amount_dec = _to_decimal(rec.amount)
            if amount_dec is None and qty_dec is not None and norm_price is not None:
                amount_dec = (qty_dec * norm_price).quantize(_AMT_QUANT, rounding=ROUND_HALF_UP)

            process = _audit_value("process_type", rec.process_type or "main")
            trace, comparison, record_notes = _format_audit_trace(rec)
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
                _safe_excel_text(_translate_flags(rec.note or "")),
                _safe_excel_text(trace),
                _safe_excel_text(uploader_name),
                _safe_excel_text(reviewer_name),
                sub.work_date,
                _STATUS[sub.status],
                reviewed,
            ]
            detail_rows.append([*row_vals, _safe_excel_text(process)])
            for kind, notes in record_notes.items():
                audit_rows.append([row_vals[1], sub.work_date, row_vals[2], row_vals[3], kind,
                                   _safe_excel_text(comparison), "；".join(dict.fromkeys(notes)), row_vals[0]])

            cat_key: CategoryKey = (product_label, spec_detail, norm_price, unit_str)
            sub_groups.setdefault(cat_key, []).append(row_vals)

            emp_key = ((rec.staff_code or "").strip(), (rec.staff_name or "").strip())
            bucket = emp_groups.get(emp_key)
            if bucket is None:
                bucket = {"sheets": set(), "workshops": set(), "qty": _QTY_ZERO, "amount": _QTY_ZERO, "unit": unit_str}
                emp_groups[emp_key] = bucket
            bucket["workshops"].add((rec.workshop or "").strip())  # type: ignore[union-attr]
            sheet_ident = (sub.id, img.id) if img is not None else (sub.id, f"noimg:{sheet_no}")
            bucket["sheets"].add(sheet_ident)  # type: ignore[union-attr]
            if bucket["unit"] != unit_str:
                bucket["unit"] = None
            if qty_dec is not None:
                bucket["qty"] = bucket["qty"] + qty_dec  # type: ignore[operator]
            if amount_dec is not None:
                bucket["amount"] = bucket["amount"] + amount_dec  # type: ignore[operator]

            pp_key = (product_label, norm_price, unit_str, process)
            totals = pp_groups[pp_key]
            if qty_dec is not None:
                totals["qty"] += qty_dec
            if amount_dec is not None:
                totals["amount"] += amount_dec
                total_amount += amount_dec.quantize(_AMT_QUANT, rounding=ROUND_HALF_UP)

        detail_groups.extend(sub_groups.items())

    emp_rows: list[list[object]] = []
    for (staff_code, staff_name), bucket in sorted(emp_groups.items()):
        workshops = sorted(bucket["workshops"])  # type: ignore[call-overload]
        workshop = "、".join(w or "未填写" for w in workshops)
        remarks = [f"跨车间：{workshop}"] if len(workshops) > 1 else []
        if bucket["unit"] is None:
            remarks.append("多单位未混加，请参见明细表")
        sheets_set = bucket["sheets"]
        qty_total: Decimal = bucket["qty"]  # type: ignore[assignment]
        amt_total: Decimal = bucket["amount"]  # type: ignore[assignment]
        emp_rows.append(
            [
                _safe_excel_text(staff_code),
                _safe_excel_text(staff_name),
                _safe_excel_text(workshop),
                len(sheets_set),  # type: ignore[arg-type]
                qty_total if bucket["unit"] is not None else "—",
                amt_total.quantize(_AMT_QUANT, rounding=ROUND_HALF_UP),
                "；".join(remarks),
            ]
        )

    pp_rows: list[list[object]] = []
    for (product_label, norm_price, unit, process), totals in sorted(
        pp_groups.items(),
        key=lambda kv: (kv[0][0], Decimal(-1) if kv[0][1] is None else kv[0][1]),
    ):
        pp_rows.append(
            [
                _safe_excel_text(product_label),
                None if norm_price is None else norm_price,
                totals["qty"],
                totals["amount"].quantize(_AMT_QUANT, rounding=ROUND_HALF_UP),
                _safe_excel_text(unit),
                _safe_excel_text(process),
            ]
        )

    employees = {code or name for code, name in emp_groups if code or name}
    return detail_rows, detail_groups, emp_rows, pp_rows, audit_rows, len(employees), total_amount


def _display_width(value: object) -> int:
    if value is None:
        return 0
    text = str(value)
    width = 0
    for ch in text:
        width += 2 if ord(ch) > 127 else 1
    return width


def _finish_sheet(ws, header: int, timestamp: str) -> None:
    ws.freeze_panes = f"D{header + 1}" if ws.title.startswith("04_") else f"A{header + 1}"
    ws.print_title_rows = f"1:{header}"
    ws.page_setup.orientation = "landscape"
    ws.page_setup.paperSize = ws.PAPERSIZE_A4
    ws.page_setup.fitToWidth = 1
    ws.page_setup.fitToHeight = 0
    ws.sheet_properties.pageSetUpPr.fitToPage = True
    ws.oddFooter.left.text = f"导出时间：{timestamp}"
    ws.oddFooter.right.text = "第 &P 页，共 &N 页"
    formats = {"提交单号": "@", "单号": "@", "工号": "@", "金额": "#,##0.00", "总金额": "#,##0.00",
               "数量": "#,##0.##", "总数量": "#,##0.##", "单价": "0.00##", "单据数": "0"}
    headers = [cell.value for cell in ws[header]]
    for cell in ws[header]:
        cell.fill = PatternFill("solid", fgColor="D6E2EC")
        cell.font = Font(bold=True, color="192D40")
        cell.border = Border(bottom=Side(style="thin", color="475569"))
    max_widths = [0] * len(headers)
    for row in ws.iter_rows(min_row=header, values_only=True):
        for idx, val in enumerate(row):
            max_widths[idx] = max(max_widths[idx], _display_width(val))
    for col_idx, max_w in enumerate(max_widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max(max_w + 3, 12), 42)
    wrap = Alignment(wrap_text=True, vertical="center")
    for row in ws.iter_rows(min_row=header + 1):
        lines = 1
        for name, cell in zip(headers, row):
            if name in formats:
                cell.number_format = formats[name]
            if name in {"备注", "异常与修正留痕", "说明", "原始识别值 → 当前值"}:
                cell.alignment = wrap
                width = int(ws.column_dimensions[cell.column_letter].width) - 3
                lines = max(lines, sum(max(1, (_display_width(line) + width - 1) // width)
                                       for line in (cell.value or "").split("\n")))
        if lines > 1:
            ws.row_dimensions[row[0].row].height = min(409, lines * 17)


def _style_summary_row(
    ws,
    row_idx: int,
    col_count: int,
    font: Font,
    fill: PatternFill,
    border: Border,
) -> None:
    for col_idx in range(1, col_count + 1):
        cell = ws.cell(row=row_idx, column=col_idx)
        cell.font = font
        cell.fill = fill
        cell.border = border


def _write_detail_sheet(
    ws,
    headers: list[str],
    detail_groups: list[tuple[CategoryKey, list[list[object]]]],
) -> None:
    col_count = len(headers)
    ws.append(headers)

    last_group_row = ws.max_row
    first_data_row = last_group_row + 1
    total_detail_count = 0
    units: set[str] = set()

    for (product_label, spec_detail, norm_price, unit_str), group_rows in detail_groups:
        start_row = last_group_row + 1
        for row in group_rows:
            ws.append(row)
        total_detail_count += len(group_rows)
        units.add(unit_str)
        end_row = start_row + len(group_rows) - 1

        subtotal_row: list[object] = [None] * col_count
        subtotal_row[5] = f"【小计】{product_label}（{len(group_rows)}条）"
        subtotal_row[6] = _safe_excel_text(spec_detail)
        subtotal_row[7] = f"=SUBTOTAL(9,H{start_row}:H{end_row})"
        subtotal_row[8] = _safe_excel_text(unit_str)
        subtotal_row[9] = norm_price
        subtotal_row[10] = f"=SUBTOTAL(9,K{start_row}:K{end_row})"
        ws.append(subtotal_row)
        last_group_row = end_row + 1
        _style_summary_row(
            ws,
            last_group_row,
            col_count,
            _SUBTOTAL_FONT,
            _SUBTOTAL_FILL,
            _SUBTOTAL_BORDER,
        )

    if total_detail_count > 0:
        common_unit = next(iter(units)) if len(units) == 1 else ""
        total_row: list[object] = [None] * col_count
        total_row[5] = f"【总计】（共{total_detail_count}条）"
        # SUBTOTAL ignores nested subtotals, so one range covers every group.
        total_row[7] = f"=SUBTOTAL(9,H{first_data_row}:H{last_group_row})" if len(units) == 1 else "—"
        total_row[8] = _safe_excel_text(common_unit)
        total_row[10] = f"=SUBTOTAL(9,K{first_data_row}:K{last_group_row})"
        ws.append(total_row)
        _style_summary_row(
            ws,
            ws.max_row,
            col_count,
            _TOTAL_FONT,
            _TOTAL_FILL,
            _TOTAL_BORDER,
        )


def _write_sheet(
    ws,
    headers: list[str],
    rows: list[list[object]],
    mixed_units: bool,
) -> None:
    col_count = len(headers)
    ws.append(headers)
    first = ws.max_row + 1
    for row in rows:
        ws.append(row)

    if rows:
        last_data_row = ws.max_row
        total_row: list[object] = [None] * col_count
        total_row[0] = "【总计】"
        for name in ("总数量", "总金额"):
            idx = headers.index(name)
            letter = get_column_letter(idx + 1)
            total_row[idx] = "—" if mixed_units and name == "总数量" else f"=SUM({letter}{first}:{letter}{last_data_row})"
        ws.append(total_row)
        _style_summary_row(
            ws,
            ws.max_row,
            col_count,
            _TOTAL_FONT,
            _TOTAL_FILL,
            _TOTAL_BORDER,
        )


def _content_disposition(filename: str) -> str:
    encoded = quote(filename)
    return f"attachment; filename=\"{encoded}\"; filename*=UTF-8''{encoded}"


def is_reexport(db: Session, submissions: list[Submission]) -> bool:
    if any(sub.export_stale for sub in submissions):
        return True
    approved_ids = [sub.id for sub in submissions if sub.status == "approved"]
    if not approved_ids:
        return False
    exports = submission_export_stats_subquery(approved_ids)
    return db.scalar(select(exports.c.last_formal_at).where(exports.c.last_formal_at.is_not(None)).limit(1)) is not None


def _archive(submissions: list[Submission], mock: bool, ext: str, confirm_mock: bool) -> tuple[str, list[tuple[str, str]], str]:
    dates = [sub.work_date for sub in submissions]
    period = "无数据"
    if dates:
        start, end = min(dates), max(dates)
        period = start.isoformat()
        if start != end:
            period += "至" + (end.strftime("%m-%d") if start.year == end.year else end.isoformat())
    warnings = []
    prefix = ""
    mock = mock or any(img.ocr_provider == "mock" for sub in submissions for img in sub.images)
    if mock:
        if not confirm_mock:
            raise HTTPException(
                status_code=409,
                detail="当前导出包含体验模拟数据（仅供演示，切勿用于正式发薪），请二次确认后再导出",
                headers={"X-Mock-Export-Confirm-Required": "1"},
            )
        prefix = "[体验模拟-勿用于发薪]_"
        warnings.append(("体验模拟数据，勿用于发薪", "FECACA"))
    status = "已审核" if dates else "空批次"
    preview = any(sub.status != "approved" for sub in submissions)
    if preview:
        status = "含未审"
        warnings.append(("包含未审核通过单据，请勿直接作为最终发薪依据", "FEF3C7"))
    purpose = "mock_demo" if mock else "non_approved_preview" if preview else "formal"
    return f"{prefix}计件工资_{period}_{status}_{len(submissions)}单.{ext}", warnings, purpose


def _export_headers(
    filename: str, submission_count: int, employee_count: int, total_amount: Decimal, purpose: str, reexport: bool,
) -> dict[str, str]:
    headers = {
        "Content-Disposition": _content_disposition(filename),
        "X-Export-Submission-Count": str(submission_count),
        "X-Export-Employee-Count": str(employee_count),
        "X-Export-Total-Amount": f"{total_amount:.2f}",
        "X-Export-Purpose": purpose,
        "X-Export-Reexport": "1" if reexport else "0",
    }
    headers["Access-Control-Expose-Headers"] = ", ".join(headers)
    return headers


def build_xlsx_response(
    submissions: list[Submission], *, is_mock_mode: bool = False, confirm_mock: bool = False, reexport: bool = False,
) -> StreamingResponse:
    filename, warnings, purpose = _archive(submissions, is_mock_mode, "xlsx", confirm_mock)
    detail_rows, detail_groups, emp_rows, pp_rows, audit_rows, employees, total = _collect_rows(submissions)
    mixed_units = len({key[3] for key, _ in detail_groups}) > 1
    wb = openpyxl.Workbook()
    wb.active.title = "01_工资明细(核对打印版)"
    employee = wb.create_sheet("02_按员工汇总")
    product = wb.create_sheet("03_按品名与单价汇总")
    raw = wb.create_sheet("04_原始明细(可筛选导入)")
    sheet_headers = [DETAIL_HEADERS, EMPLOYEE_SUMMARY_HEADERS, PRODUCT_PRICE_SUMMARY_HEADERS, RAW_HEADERS]
    if audit_rows:
        audit = wb.create_sheet("05_异常与修正留痕")
        sheet_headers.append(AUDIT_HEADERS)
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    for ws, headers in zip(wb, sheet_headers, strict=True):
        for index, (text, color) in enumerate(warnings, 1):
            ws.append([text])
            ws.merge_cells(start_row=index, end_row=index, start_column=1, end_column=len(headers))
            cell = ws.cell(index, 1)
            cell.fill = PatternFill("solid", fgColor=color)
            cell.font = Font(bold=True, color="7C2D12")
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            ws.row_dimensions[index].height = 32
    _write_detail_sheet(wb.active, DETAIL_HEADERS, detail_groups)
    _write_sheet(employee, EMPLOYEE_SUMMARY_HEADERS, emp_rows, mixed_units)
    _write_sheet(product, PRODUCT_PRICE_SUMMARY_HEADERS, pp_rows, mixed_units)
    raw.append(RAW_HEADERS)
    for row in detail_rows:
        raw.append(row)
    raw.auto_filter.ref = f"A{len(warnings) + 1}:{get_column_letter(len(RAW_HEADERS))}{raw.max_row}"
    if audit_rows:
        audit.append(AUDIT_HEADERS)
        for row in audit_rows:
            audit.append(row)
    for ws in wb:
        _finish_sheet(ws, len(warnings) + 1, timestamp)

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers=_export_headers(filename, len(submissions), employees, total, purpose, reexport),
    )


def _format_decimal(value: Decimal) -> str:
    text = format(value.normalize(), "f")
    return "0" if text == "-0" else text


def build_csv_response(
    submissions: list[Submission], *, is_mock_mode: bool = False, confirm_mock: bool = False, reexport: bool = False,
) -> StreamingResponse:
    filename, warnings, purpose = _archive(submissions, is_mock_mode, "csv", confirm_mock)
    detail_rows, *_, employees, total = _collect_rows(submissions)
    buf = io.StringIO()
    writer = csv.writer(buf)
    for text, _ in warnings:
        writer.writerow([f"【{text}】"])
    writer.writerow(DETAIL_HEADERS)
    for row in detail_rows:
        writer.writerow([_format_decimal(v) if isinstance(v, Decimal) else v for v in row[:len(DETAIL_HEADERS)]])

    content = ("\ufeff" + buf.getvalue()).encode("utf-8")
    return StreamingResponse(
        iter([content]),
        media_type="text/csv; charset=utf-8-sig",
        headers=_export_headers(filename, len(submissions), employees, total, purpose, reexport),
    )
