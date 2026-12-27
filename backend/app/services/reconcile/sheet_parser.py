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


_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")
MAX_ALIAS_INPUT_LEN = 500


class _AliasParser:
    def __init__(self, pattern: str):
        self.pattern = pattern.translate(_DIGITS)
        self.i = 0

    def take(self, token: str) -> bool:
        if not self.pattern.startswith(token, self.i):
            return False
        self.i += len(token)
        return True

    def char(self) -> str:
        if self.i == len(self.pattern):
            raise ValueError("别名正则缺少字符或结束括号")
        self.i += 1
        c = self.pattern[self.i - 1]
        if c != "\\":
            return c.lower()
        self.i += 1
        escape = self.pattern[self.i - 1:self.i]
        if escape in ("d", "D", "s", "S", "w", "W"):
            return "\\" + escape
        if not escape or escape not in r"\.*+?()[]{}|^$-":
            raise ValueError("别名正则不支持该转义或反向引用")
        return escape

    def atom(self):
        if self.take("("):
            group = self.expression()
            if not self.take(")"):
                raise ValueError("别名正则缺少右括号")
            return group
        if self.take("."):
            return ("char", lambda c: True)
        if self.pattern[self.i] in "^$":
            return (self.char(),)
        if self.pattern[self.i] in "*+?{}]":
            raise ValueError("别名正则量词或括号位置错误")
        bracket = self.take("[")
        negate = bracket and self.take("^")
        tests = []
        while not bracket or not self.take("]"):
            start = self.char()
            if bracket and not self.pattern.startswith("-]", self.i) and self.take("-"):
                end = self.char()
                if len(start) != 1 or len(end) != 1 or start > end:
                    raise ValueError("别名正则字符范围无效")
                tests.append(lambda c, a=start, b=end: a <= c <= b)
            elif start == r"\s":
                tests.append(str.isspace)
            elif start == r"\S":
                tests.append(lambda c: not c.isspace())
            elif start == r"\d":
                tests.append(lambda c: "0" <= c <= "9")
            elif start == r"\D":
                tests.append(lambda c: not ("0" <= c <= "9"))
            elif start == r"\w":
                tests.append(lambda c: c == "_" or (c.isascii() and c.isalnum()))
            elif start == r"\W":
                tests.append(lambda c: not (c == "_" or (c.isascii() and c.isalnum())))
            else:
                tests.append(start.__eq__)
            if not bracket:
                return ("char", tests[0])
        if not tests:
            raise ValueError("别名正则字符集不能为空")
        return ("char", lambda c: any(test(c) for test in tests) != negate)

    def repeat(self, atom):
        if atom[0] in ("^", "$"):
            return atom
        for token, bounds in (("*", (0, None)), ("+", (1, None)), ("?", (0, 1))):
            if self.take(token):
                return ("repeat", atom, *bounds)
        if not self.take("{"):
            return atom
        end = self.pattern.find("}", self.i)
        low, comma, high = self.pattern[self.i:end].partition(",")
        if end < 0 or not (low + high).isascii() or not low.isdecimal() or (high and not high.isdecimal()):
            raise ValueError("别名正则重复次数无效")
        self.i = end + 1
        m = int(low)
        n = (int(high) if high else None) if comma else m
        if m > 20 or (n is not None and not m <= n <= 20):
            raise ValueError("别名正则重复次数须递增且不超过 20")
        return ("repeat", atom, m, n)

    def expression(self):
        choices = []
        while True:
            parts = []
            while self.i < len(self.pattern) and self.pattern[self.i] not in "|)":
                parts.append(self.repeat(self.atom()))
            choices.append(("seq", parts))
            if not self.take("|"):
                return ("or", choices)


def _compile_alias(pattern: str):
    if len(pattern) > 128:
        raise ValueError("别名正则不能超过 128 个字符")
    parser = _AliasParser(pattern)
    tree = parser.expression()
    if parser.i != len(parser.pattern):
        raise ValueError("别名正则多余的右括号")
    states = [("match", None, None)]

    def emit(op, arg, out):
        if len(states) >= 256:
            raise ValueError("别名正则展开后不能超过 256 个状态")
        states.append((op, arg, out))
        return len(states) - 1

    # Compile backwards into a shared continuation; even empty copies cost a state.
    def build(node, out):
        op = node[0]
        if op == "seq":
            for part in reversed(node[1]):
                out = build(part, out)
            return out if node[1] else emit("split", out, out)
        if op == "or":
            start = build(node[1][0], out)
            for choice in node[1][1:]:
                start = emit("split", start, build(choice, out))
            return start
        if op == "repeat":
            _, child, low, high = node
            if high == 0:
                return emit("split", out, out)
            if high is None:
                loop = emit("split", None, out)
                body = build(child, loop)
                states[loop] = ("split", body, out)
                out = body if low else loop
                low = max(0, low - 1)
            else:
                for _ in range(high - low):
                    out = emit("split", build(child, out), out)
            for _ in range(low):
                out = build(child, out)
            return out
        return emit(op, node[1] if op == "char" else None, out)

    start = build(tree, 0)

    def search(text: str) -> bool:
        pending = []
        for i in range(len(text) + 1):
            pending.append(start)
            seen = set()
            following = []
            # One visit per state per position, including cyclic epsilon transitions.
            while pending:
                state = pending.pop()
                if state in seen:
                    continue
                seen.add(state)
                op, arg, out = states[state]
                if op == "match":
                    return True
                if op == "split":
                    pending.extend((arg, out))
                elif (op == "^" and i == 0) or (op == "$" and i == len(text)):
                    pending.append(out)
                elif op == "char" and i < len(text) and arg(text[i]):
                    following.append(out)
            pending = following
        return False

    return search


def validate_safe_alias_pattern(pattern: str) -> tuple[bool, str | None]:
    try:
        _compile_alias(pattern)
    except ValueError as exc:
        return False, str(exc)
    return True, None


def _rule_matches(raw_pattern: str, text: str) -> bool:
    if not raw_pattern:
        return False
    text = text[:MAX_ALIAS_INPUT_LEN].translate(_DIGITS).lower()[:MAX_ALIAS_INPUT_LEN]
    try:
        search = _compile_alias(raw_pattern)
    except ValueError:
        return raw_pattern.translate(_DIGITS).lower() in text
    return search(text)


def _header_matches(pattern: str, text: str) -> bool:
    if _rule_matches(pattern, text):
        return True
    # Separate header fields may arrive in any order across layouts.
    if ".*" not in pattern or not validate_safe_alias_pattern(pattern)[0]:
        return False
    parts = [part.strip() for part in pattern.split(".*") if part.strip()]
    return bool(parts) and all(validate_safe_alias_pattern(p)[0] and _rule_matches(p, text) for p in parts)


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

    active_rules = sorted(
        (r for r in alias_rules if r.is_active and r.canonical_value),
        key=lambda r: r.priority,
        reverse=True,
    )
    matched = [r for r in active_rules if _header_matches(r.raw_pattern, text_norm)]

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
