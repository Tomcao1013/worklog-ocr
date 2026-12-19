import re
from collections.abc import Sequence
from typing import Any

from app.services.ocr.schema import (
    DateColumnHeader,
    ExtraSpecAnnotation,
    RedInkCandidate,
)
from app.services.reconcile.types import FlagItem, MasterAliasRule

_FULLWIDTH_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")
SHEET_NO_RE = re.compile(r"No\.?\s*(\d{6,8})", re.IGNORECASE)
RAW_DIGITS_RE = re.compile(r"\b(\d{6,8})\b")
_REGEX_META_RE = re.compile(r"[.*+?^${}()|\[\]\\]")
_WS_RE = re.compile(r"\s+")


def _norm_digits(text: str) -> str:
    return text.translate(_FULLWIDTH_DIGITS).strip()


def extract_sheet_no(
    sheet_no_raw: str | None,
    red_ink_candidates: Sequence[RedInkCandidate] | None = None,
) -> str | None:
    """Extract 6-8 digit sheet number from sheet_no_raw or red ink candidates."""
    if sheet_no_raw:
        norm = _norm_digits(sheet_no_raw)
        m = SHEET_NO_RE.search(norm)
        if m:
            return m.group(1)
        m_raw = RAW_DIGITS_RE.search(norm)
        if m_raw:
            return m_raw.group(1)

    if red_ink_candidates:
        for cand in red_ink_candidates:
            norm = _norm_digits(cand.text_raw or "")
            m = SHEET_NO_RE.search(norm)
            if m:
                return m.group(1)

    return None


def check_date_sequence(
    date_columns: Sequence[DateColumnHeader | dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[FlagItem]]:
    """Validate monotonicity of non-empty date column day numbers (1..31).

    Never mutates `day_number`; attaches `suggested_day` and emits info-level
    `DATE_SEQ_ANOMALY` flags on jumps.
    """
    normalized: list[dict[str, Any]] = []
    for item in date_columns:
        if isinstance(item, DateColumnHeader):
            normalized.append(item.model_dump())
        elif isinstance(item, dict):
            normalized.append(dict(item))

    normalized.sort(key=lambda c: int(c.get("col_index", 0)))
    flags: list[FlagItem] = []
    prev_day: int | None = None

    for col in normalized:
        day = col.get("day_number")
        col_idx = col.get("col_index")
        raw_text = col.get("raw_text")

        if day is None:
            continue

        try:
            day_int = int(day)
        except (TypeError, ValueError):
            continue

        if day_int < 1 or day_int > 31:
            flags.append(
                FlagItem(
                    code="DATE_SEQ_ANOMALY",
                    severity="info",
                    field=f"date_columns[{col_idx}]",
                    message=f"第 {col_idx} 列日期「{raw_text or day_int}」超出 1-31 范围",
                    suggested_value=None,
                    meta={"col_index": col_idx, "raw_text": raw_text, "day_number": day_int},
                )
            )
            continue

        if prev_day is not None and day_int <= prev_day:
            suggested_day: int | None = None
            if prev_day >= 20 and day_int < 10 and day_int + 20 == prev_day + 1:
                suggested_day = day_int + 20
            elif prev_day >= 10 and day_int < 10 and day_int + 10 == prev_day + 1:
                suggested_day = day_int + 10
            elif prev_day >= 20 and day_int < 10 and prev_day < day_int + 20 <= 31:
                suggested_day = day_int + 20
            elif prev_day >= 10 and day_int < 10 and prev_day < day_int + 10 <= 31:
                suggested_day = day_int + 10

            if suggested_day is not None:
                col["suggested_day"] = suggested_day
                msg = f"第 {col_idx} 列日期「{raw_text or f'{day_int}日'}」在 {prev_day}日 之后，疑似误写为 {suggested_day}日"
            else:
                msg = f"第 {col_idx} 列日期「{raw_text or f'{day_int}日'}」在 {prev_day}日 之后出现回退"

            flags.append(
                FlagItem(
                    code="DATE_SEQ_ANOMALY",
                    severity="info",
                    field=f"date_columns[{col_idx}]",
                    message=msg,
                    suggested_value=suggested_day,
                    meta={
                        "col_index": col_idx,
                        "raw_text": raw_text,
                        "day_number": day_int,
                        "prev_day": prev_day,
                        "suggested_day": suggested_day,
                    },
                )
            )
            prev_day = suggested_day if suggested_day is not None else day_int
        else:
            prev_day = day_int

    return normalized, flags


def _extract_extra_spec_text(item: ExtraSpecAnnotation | dict[str, Any] | str) -> str:
    if isinstance(item, ExtraSpecAnnotation):
        return (item.text_raw or "").strip()
    if isinstance(item, dict):
        return str(item.get("text_raw") or "").strip()
    return str(item).strip()


def _rule_matches(pattern: str, text_norm: str, text_compact: str) -> bool:
    pat_norm = _WS_RE.sub(" ", pattern.strip())
    if not pat_norm:
        return False

    pat_compact = _WS_RE.sub("", pat_norm)
    if pat_norm.lower() in text_norm.lower():
        return True
    if pat_compact and pat_compact.lower() in text_compact.lower():
        return True

    if _REGEX_META_RE.search(pat_norm):
        try:
            if re.search(pat_norm, text_norm, re.IGNORECASE):
                return True
        except re.error:
            return False

        # Header fields (product_name_raw, price_field_text_raw, extra_spec_annotations)
        # have no guaranteed order across layouts, so allow `.*`-separated parts to
        # match independently when all parts are present in the combined header text.
        if ".*" in pat_norm:
            segments = [s.strip() for s in pat_norm.split(".*") if s.strip()]
            if segments:
                try:
                    if all(re.search(seg, text_norm, re.IGNORECASE) for seg in segments):
                        return True
                except re.error:
                    return False

    return False


def combine_and_normalize_spec(
    product_name_raw: str | None,
    price_field_text_raw: str | None,
    extra_specs: Sequence[ExtraSpecAnnotation | dict[str, Any] | str] | None,
    alias_rules: Sequence[MasterAliasRule],
) -> tuple[str, str | None, list[FlagItem]]:
    """Combine header spec fields and normalize via active alias rules."""
    parts: list[str] = []
    seen: set[str] = set()

    def _add_part(raw: str | None) -> None:
        if not raw:
            return
        cleaned = _WS_RE.sub(" ", raw.strip())
        if not cleaned:
            return
        if SHEET_NO_RE.search(cleaned):
            return
        if cleaned not in seen:
            seen.add(cleaned)
            parts.append(cleaned)

    _add_part(product_name_raw)
    _add_part(price_field_text_raw)
    if extra_specs:
        for item in extra_specs:
            _add_part(_extract_extra_spec_text(item))

    spec_combined_raw = " ".join(parts)
    if not spec_combined_raw:
        return (
            "",
            None,
            [
                FlagItem(
                    code="SPEC_UNRESOLVED",
                    severity="warning",
                    field="normalized_product",
                    message="未提取到品名/规格描述，请手动选择或填写规范品名",
                )
            ],
        )

    text_norm = _WS_RE.sub(" ", spec_combined_raw)
    text_compact = _WS_RE.sub("", text_norm)

    active_rules = sorted(
        (r for r in alias_rules if r.is_active and r.canonical_value),
        key=lambda r: r.priority,
        reverse=True,
    )
    matched = [r for r in active_rules if _rule_matches(r.raw_pattern, text_norm, text_compact)]

    if not matched:
        return (
            spec_combined_raw,
            None,
            [
                FlagItem(
                    code="SPEC_UNRESOLVED",
                    severity="warning",
                    field="normalized_product",
                    message=f"规格「{spec_combined_raw}」未命中词表别名规则，请手动确认规范品名",
                    meta={"spec_combined_raw": spec_combined_raw},
                )
            ],
        )

    top_priority = matched[0].priority
    top_canonicals = sorted({r.canonical_value for r in matched if r.priority == top_priority})
    if len(top_canonicals) > 1:
        return (
            spec_combined_raw,
            None,
            [
                FlagItem(
                    code="SPEC_UNRESOLVED",
                    severity="warning",
                    field="normalized_product",
                    message=f"规格「{spec_combined_raw}」命中多条冲突别名规则：{' / '.join(top_canonicals)}",
                    meta={"spec_combined_raw": spec_combined_raw, "candidates": top_canonicals},
                )
            ],
        )

    return spec_combined_raw, top_canonicals[0], []
