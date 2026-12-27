import re

from app.services.reconcile.types import FlagItem, MasterEmployee, ProcessType

_FULLWIDTH_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")
EMP_LABEL_RE = re.compile(r"^(\d{1,4})\s*([车称挑])?$")
EMP_CODE_RE = re.compile(r"^\d{1,4}$")

_SUFFIX_PROCESS: dict[str, ProcessType] = {"车": "chemao", "称": "chengmao", "挑": "chengmao"}

PROCESS_DISPLAY_NAMES: dict[ProcessType, str] = {
    "chemao": "车毛",
    "chengmao": "称毛",
}


_CONFUSABLES = str.maketrans("OoDIlL|SsBZz", "000111155822")


def _one_edit_apart(a: str, b: str) -> bool:
    if len(a) != len(b):
        short, long = sorted((a, b), key=len)
        return len(long) == len(short) + 1 and any(
            long[:i] + long[i + 1:] == short for i in range(len(long))
        )
    diff = [i for i, char in enumerate(a) if char != b[i]]
    if len(diff) != 2:
        return len(diff) == 1
    i, j = diff
    return j == i + 1 and a[i] == b[j] and a[j] == b[i]


def suggest_employees(
    raw_code: str, employees_by_code: dict[str, MasterEmployee], limit: int = 3,
) -> list[dict[str, str]]:
    raw = raw_code.strip()
    process_type = _SUFFIX_PROCESS.get(raw[-1:])
    code_part = raw[:-1].rstrip() if process_type else raw
    digits = code_part.translate(_FULLWIDTH_DIGITS).translate(_CONFUSABLES)
    if limit <= 0 or not digits.isdecimal() or len(digits) > 5:
        return []

    ranked = {}
    for emp in employees_by_code.values():
        code = emp.emp_code
        if not emp.is_active or code in ranked:
            continue
        if digits == code and raw != code:
            rank = 0
        elif _one_edit_apart(digits, code):
            rank = 1
        else:
            continue
        ranked[code] = (rank, emp)

    return [
        {"emp_code": code, "name": emp.name, "workshop": emp.workshop,
         "reason": "易混淆字符" if rank == 0 else "1位偏差",
         **({"process_type": process_type} if process_type else {})}
        for code, (rank, emp) in sorted(ranked.items(), key=lambda item: (item[1][0], item[0]))[:limit]
    ]


def parse_emp_label(
    emp_label_raw: str,
    section: str = "upper_main",
    employees_by_code: dict[str, MasterEmployee] | None = None,
) -> tuple[str, ProcessType, list[FlagItem]]:
    """Split an employee label (e.g. '516车', '504称', '506') into code and process_type."""
    cleaned = (emp_label_raw or "").translate(_FULLWIDTH_DIGITS).strip()
    m = EMP_LABEL_RE.match(cleaned)
    if not m:
        suggestions = suggest_employees(emp_label_raw or "", employees_by_code) if employees_by_code else []
        return (
            "",
            "main",
            [
                FlagItem(
                    code="INVALID_EMP_LABEL",
                    severity="error",
                    field="emp_label_raw",
                    message=f"工号格式非法：「{emp_label_raw or ''}」",
                    meta={"suggestions": suggestions} if suggestions else None,
                )
            ],
        )

    staff_code = m.group(1)
    process_type = _SUFFIX_PROCESS.get(m.group(2) or "", "main")

    return staff_code, process_type, []


def is_valid_staff_code(staff_code: str) -> bool:
    return bool(EMP_CODE_RE.match((staff_code or "").translate(_FULLWIDTH_DIGITS).strip()))


def match_employee(
    staff_code: str,
    employees_by_code: dict[str, MasterEmployee],
) -> tuple[str, str, list[FlagItem]]:
    """Lookup staff_code in active roster. Miss emits warning UNKNOWN_EMP_ID (never error)."""
    code = (staff_code or "").strip()
    if not code:
        return "", "", []

    emp = employees_by_code.get(code)
    if emp is not None and emp.is_active:
        return emp.name, emp.workshop, []

    return (
        "",
        "",
        [
            FlagItem(
                code="UNKNOWN_EMP_ID",
                severity="warning",
                field="staff_code",
                message=f"工号 {code} 不在花名册中，请补录花名册或手动填写姓名",
                meta={"staff_code": code, "suggestions": suggest_employees(code, employees_by_code)},
            )
        ],
    )


def resolve_product_spec(
    process_type: ProcessType,
    normalized_product: str | None,
    spec_combined_raw: str,
) -> str:
    if process_type in PROCESS_DISPLAY_NAMES:
        return PROCESS_DISPLAY_NAMES[process_type]
    return normalized_product or spec_combined_raw or ""
