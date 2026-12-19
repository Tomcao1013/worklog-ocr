import re

from app.services.reconcile.types import FlagItem, MasterEmployee, ProcessType

_FULLWIDTH_DIGITS = str.maketrans("０１２３４５６７８９", "0123456789")
EMP_LABEL_RE = re.compile(r"^(\d{2,4})\s*([车称挑])?$")
EMP_CODE_RE = re.compile(r"^\d{2,4}$")

PROCESS_DISPLAY_NAMES: dict[ProcessType, str] = {
    "chemao": "车毛",
    "chengmao": "称毛",
}


def parse_emp_label(
    emp_label_raw: str,
    section: str = "upper_main",
) -> tuple[str, ProcessType, list[FlagItem]]:
    """Split an employee label (e.g. '516车', '504称', '506') into code and process_type."""
    cleaned = (emp_label_raw or "").translate(_FULLWIDTH_DIGITS).strip()
    m = EMP_LABEL_RE.match(cleaned)
    if not m:
        return (
            "",
            "main",
            [
                FlagItem(
                    code="INVALID_EMP_LABEL",
                    severity="error",
                    field="emp_label_raw",
                    message=f"工号格式非法：「{emp_label_raw or ''}」",
                )
            ],
        )

    staff_code = m.group(1)
    suffix = m.group(2)
    if suffix == "车":
        process_type: ProcessType = "chemao"
    elif suffix in ("称", "挑"):
        process_type = "chengmao"
    else:
        process_type = "main"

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
                meta={"staff_code": code},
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
