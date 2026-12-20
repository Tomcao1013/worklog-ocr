from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import openpyxl
import xlrd

_WHITESPACE_RE = re.compile(r"[\s\u3000]+")
_FULLWIDTH_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")

EMPLOYEE_HEADER_MAP: dict[str, str] = {
    "emp_code": "emp_code",
    "工号": "emp_code",
    "员工编号": "emp_code",
    "name": "name",
    "姓名": "name",
    "workshop": "workshop",
    "车间": "workshop",
    "部门": "workshop",
    "部门/车间": "workshop",
    "is_active": "is_active",
    "启用": "is_active",
    "状态": "is_active",
}


@dataclass(frozen=True)
class ParsedEmployeeRow:
    emp_code: str
    name: str
    workshop: str


def clean_text(value: Any) -> str:
    """Normalize a cell value to string and remove all whitespace (including full-width spaces)."""
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return _WHITESPACE_RE.sub("", str(value))


def clean_emp_code(value: Any) -> str:
    """Normalize employee code from Excel float/int/str into compact ASCII digits or string."""
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    text = _WHITESPACE_RE.sub("", str(value)).translate(_FULLWIDTH_DIGITS)
    if text.endswith(".0") and text[:-2].isdigit():
        text = text[:-2]
    return text


def _raw_cell_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()


def read_spreadsheet_rows(raw: bytes, ext: str) -> list[tuple[int, list[Any]]]:
    """Read raw rows as (1-based row_num, values) from .csv, .xlsx, or .xls bytes."""
    ext = ext.lower()
    rows: list[tuple[int, list[Any]]] = []

    if ext == ".csv":
        text = raw.decode("utf-8-sig")
        reader = csv.reader(io.StringIO(text))
        for row_num, values in enumerate(reader, start=1):
            rows.append((row_num, values))
        return rows

    if ext == ".xlsx":
        wb = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        try:
            ws = wb.active
            if ws is None:
                raise ValueError("Excel 无有效工作表")
            for row_num, values in enumerate(ws.iter_rows(values_only=True), start=1):
                rows.append((row_num, list(values)))
        finally:
            wb.close()
        return rows

    if ext == ".xls":
        wb = xlrd.open_workbook(file_contents=raw)
        if wb.nsheets == 0:
            raise ValueError("Excel 无有效工作表")
        sh = wb.sheet_by_index(0)
        for r in range(sh.nrows):
            rows.append((r + 1, [sh.cell_value(r, c) for c in range(sh.ncols)]))
        return rows

    raise ValueError(f"不支持的文件格式：{ext}")


def find_header_row_index(
    rows: list[tuple[int, list[Any]]],
    header_map: dict[str, str],
    *,
    max_scan: int = 10,
    required_keys: set[str] | None = None,
) -> tuple[int, list[str | None]] | None:
    """Scan up to `max_scan` rows to find the best matching header row."""
    best_idx = -1
    best_keys: list[str | None] = []
    best_score = 0

    for idx, (_, values) in enumerate(rows[:max_scan]):
        col_keys: list[str | None] = []
        matched_set: set[str] = set()
        for cell in values:
            raw_key = _raw_cell_str(cell).lstrip("\ufeff")
            compact_key = _WHITESPACE_RE.sub("", raw_key)
            key = (
                header_map.get(raw_key.lower())
                or header_map.get(raw_key)
                or header_map.get(compact_key.lower())
                or header_map.get(compact_key)
            )
            col_keys.append(key)
            if key is not None:
                matched_set.add(key)

        if not matched_set:
            continue
        if required_keys and required_keys.issubset(matched_set):
            return idx, col_keys
        if len(matched_set) > best_score:
            best_score = len(matched_set)
            best_idx = idx
            best_keys = col_keys

    if best_idx >= 0:
        return best_idx, best_keys
    return None


def load_employees_from_file(path: Path) -> list[ParsedEmployeeRow]:
    """Load and clean employee roster from a local .xls/.xlsx/.csv file."""
    raw = path.read_bytes()
    rows = read_spreadsheet_rows(raw, path.suffix.lower())
    header_match = find_header_row_index(
        rows,
        EMPLOYEE_HEADER_MAP,
        max_scan=10,
        required_keys={"emp_code", "name"},
    )
    if header_match is None:
        raise ValueError(f"未能在 {path.name} 中识别到工号/姓名表头")

    header_idx, col_keys = header_match
    result: list[ParsedEmployeeRow] = []
    seen_codes: set[str] = set()

    for _, values in rows[header_idx + 1 :]:
        mapped: dict[str, Any] = {}
        for col_idx, key in enumerate(col_keys):
            if key is not None:
                mapped[key] = values[col_idx] if col_idx < len(values) else None

        emp_code = clean_emp_code(mapped.get("emp_code"))
        name = clean_text(mapped.get("name"))
        if not emp_code or not name:
            # Skip blank placeholder rows and footer rows (e.g. "制表: 曹 静")
            continue
        if emp_code in seen_codes:
            continue
        seen_codes.add(emp_code)

        workshop = clean_text(mapped.get("workshop")) or "毛条车间"
        result.append(ParsedEmployeeRow(emp_code=emp_code, name=name, workshop=workshop))

    return result
