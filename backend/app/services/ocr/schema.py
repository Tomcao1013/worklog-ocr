import math
from typing import Any, Literal

from pydantic import BaseModel, Field, model_validator

_FULLWIDTH_TRANS = str.maketrans("０１２３４５６７８９．＋－，", "0123456789.+-,")


def _normalize_text(value: str) -> str:
    return value.translate(_FULLWIDTH_TRANS).strip()


def _soft_parse_float(value: Any) -> tuple[float | None, bool]:
    """Safely convert a value to float.

    Returns (parsed_value, parse_error). Empty/None values return (None, False);
    non-empty unparseable values return (None, True).
    """
    if value is None:
        return None, False
    if isinstance(value, bool):
        return None, True
    if isinstance(value, (int, float)):
        num = float(value)
        return (num, False) if math.isfinite(num) else (None, True)
    if isinstance(value, str):
        norm = _normalize_text(value)
        if not norm:
            return None, False
        try:
            num = float(norm.replace(",", ""))
        except ValueError:
            return None, True
        return (num, False) if math.isfinite(num) else (None, True)
    return None, True


def _soft_parse_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) and value.is_integer() else None
    if isinstance(value, str):
        norm = _normalize_text(value).replace(",", "")
        if not norm:
            return None
        try:
            return int(norm)
        except ValueError:
            return None
    return None


def _trim_optional_str(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value.strip()
    return str(value).strip()


class TextValueField(BaseModel):
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    confidence: float | None = None
    parse_error: bool = False

    @model_validator(mode="before")
    @classmethod
    def _coerce_fields(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if "raw_text" in out:
            out["raw_text"] = _trim_optional_str(out["raw_text"])
        if "value" in out:
            parsed, err = _soft_parse_float(out["value"])
            out["value"] = parsed
            out["parse_error"] = bool(out.get("parse_error", False)) or err
        return out


class ExtraSpecAnnotation(BaseModel):
    text_raw: str
    is_red_ink: bool = False
    location_hint: str | None = None


class DateColumnHeader(BaseModel):
    col_index: int  # 1..10
    raw_text: str | None = None
    day_number: int | None = None
    sub_annotation: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _coerce_fields(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if "raw_text" in out:
            out["raw_text"] = _trim_optional_str(out["raw_text"])
        if "day_number" in out:
            out["day_number"] = _soft_parse_int(out["day_number"])
        return out


class RedInkCandidate(BaseModel):
    text_raw: str
    numeric_value: float | None = None
    zone: Literal["header_or_title", "in_grid", "bottom_process", "spec_or_other"]
    has_brace: bool = False
    linked_row_refs: list[str] = Field(default_factory=list)
    location_hint: str | None = None
    confidence: float | None = None

    @model_validator(mode="before")
    @classmethod
    def _coerce_fields(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if "text_raw" in out and isinstance(out["text_raw"], str):
            out["text_raw"] = out["text_raw"].strip()
        if "numeric_value" in out:
            parsed, _ = _soft_parse_float(out["numeric_value"])
            out["numeric_value"] = parsed
        return out


def _soft_parse_bbox_norm(value: Any) -> list[int] | None:
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    if not all(type(v) in (int, float) and 0 <= v <= 1000 for v in value):
        return None
    x1, y1, x2, y2 = map(round, value)
    return [x1, y1, x2, y2] if x1 < x2 and y1 < y2 else None


class _LocatedExtraction(BaseModel):
    bbox_norm: list[int] | None = None

    @model_validator(mode="before")
    @classmethod
    def _coerce_bbox(cls, data: Any) -> Any:
        if isinstance(data, dict) and "bbox_norm" in data:
            return {**data, "bbox_norm": _soft_parse_bbox_norm(data["bbox_norm"])}
        return data


class DailyCellExtraction(_LocatedExtraction):
    col_index: int  # 1..10
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None
    parse_error: bool = False

    @model_validator(mode="before")
    @classmethod
    def _coerce_fields(cls, data: Any) -> Any:
        if not isinstance(data, dict):
            return data
        out = dict(data)
        if "raw_text" in out:
            out["raw_text"] = _trim_optional_str(out["raw_text"])
        if "value" in out:
            parsed, err = _soft_parse_float(out["value"])
            out["value"] = parsed
            out["parse_error"] = bool(out.get("parse_error", False)) or err
        return out


class RowExtraction(_LocatedExtraction):
    row_seq: int
    section: Literal["upper_main", "bottom_process"]
    block_index: int = 1
    emp_label_raw: str
    name_raw: str | None = None
    daily_cells: list[DailyCellExtraction] = Field(default_factory=list)
    row_total: TextValueField | None = None
    row_note: str | None = None


class SheetHeaderExtraction(BaseModel):
    product_name_raw: str | None = None
    price_field_text_raw: str | None = None
    extra_spec_annotations: list[ExtraSpecAnnotation] = Field(default_factory=list)
    date_columns: list[DateColumnHeader] = Field(default_factory=list)
    upper_grand_total: TextValueField | None = None


class RawSheetExtraction(BaseModel):
    image_orientation_deg: Literal[0, 90, 180, 270] = 0
    form_title: str | None = None
    sheet_no_raw: str | None = None
    document_confidence: float | None = None
    header: SheetHeaderExtraction = Field(default_factory=SheetHeaderExtraction)
    red_ink_candidates: list[RedInkCandidate] = Field(default_factory=list)
    rows: list[RowExtraction] = Field(default_factory=list)


def parse_raw_sheet_extraction(payload: dict[str, Any]) -> RawSheetExtraction:
    """Validate and soft-parse a raw extraction dictionary into RawSheetExtraction."""
    return RawSheetExtraction.model_validate(payload)
