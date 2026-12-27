from decimal import Decimal
from typing import Any, Literal

from pydantic import BaseModel, Field

Severity = Literal["error", "warning", "info"]
ProcessType = Literal["main", "chemao", "chengmao"]
SectionType = Literal["upper_main", "bottom_process"]
QuantitySource = Literal["row_total", "daily_sum_fallback", "manual"]
TriageStatus = Literal["green", "yellow", "red"]


class FlagItem(BaseModel):
    """Structured validation or reconciliation flag.

    For numeric suggestions such as PRICE_CONFLICT, `suggested_value` is a
    JSON-serializable float (e.g. `2.25`) so frontend action chips and Decimal
    consumers can both use it directly (`Decimal(str(flag.suggested_value))`).
    """

    code: str
    severity: Severity
    field: str
    message: str
    suggested_value: Any = None
    meta: dict[str, Any] | None = None


class MasterEmployee(BaseModel):
    emp_code: str
    name: str
    workshop: str = ""
    is_active: bool = True


class MasterPieceRate(BaseModel):
    product_key: str
    process_type: ProcessType
    unit_price: Decimal
    workshop: str = ""
    is_active: bool = True


class MasterAliasRule(BaseModel):
    raw_pattern: str
    canonical_value: str
    priority: int = 100
    category: str = "product"
    is_active: bool = True


class MasterDataContext(BaseModel):
    employees_by_code: dict[str, MasterEmployee] = Field(default_factory=dict)
    piece_rates: list[MasterPieceRate] = Field(default_factory=list)
    alias_rules: list[MasterAliasRule] = Field(default_factory=list)
    existing_sheet_nos: dict[str, list[str]] | set[str] = Field(default_factory=dict)
    existing_entry_keys: set[tuple[str, str, str, Decimal]] = Field(default_factory=set)


class ReconciledDailyCell(BaseModel):
    col_index: int
    day_number: int | None = None
    date_header_raw: str | None = None
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None


class ReconciledRecord(BaseModel):
    row_index: int
    bbox_norm: list[int] | None = None
    cell_bboxes: dict[str, list[int]] = Field(default_factory=dict)
    section: SectionType
    block_index: int = 1
    emp_label_raw: str
    staff_code: str
    staff_name: str
    workshop: str
    process_type: ProcessType
    product_spec: str
    quantity: float | None = None
    quantity_source: QuantitySource
    unit: str = "条"
    unit_price: Decimal | None = None
    amount: Decimal | None = None
    confidence: float | None = None
    is_altered: bool = False
    flags: list[FlagItem] = Field(default_factory=list)
    daily_cells: list[ReconciledDailyCell] = Field(default_factory=list)
    note: str | None = None


class ReconciledSheet(BaseModel):
    sheet_no: str | None = None
    form_title: str | None = None
    product_name_raw: str | None = None
    price_field_text_raw: str | None = None
    extra_specs: list[dict[str, Any]] = Field(default_factory=list)
    spec_combined_raw: str = ""
    normalized_product: str | None = None
    main_unit_price: Decimal | None = None
    date_columns: list[dict[str, Any]] = Field(default_factory=list)
    upper_grand_total_raw: str | None = None
    upper_grand_total: float | None = None
    records: list[ReconciledRecord] = Field(default_factory=list)
    sheet_flags: list[FlagItem] = Field(default_factory=list)
    triage_status: TriageStatus
    auto_verify_eligible: bool
    process_sums: dict[str, float | None] = Field(default_factory=dict)


class EditableDailyCellInput(BaseModel):
    col_index: int
    day_number: int | None = None
    date_header_raw: str | None = None
    raw_text: str | None = None
    value: float | None = None
    is_altered: bool = False
    is_red_ink: bool = False
    confidence: float | None = None


class EditableRecordInput(BaseModel):
    record_id: int | None = None
    row_index: int = 0
    section: SectionType = "upper_main"
    block_index: int = 1
    emp_label_raw: str = ""
    staff_code: str = ""
    staff_name: str = ""
    workshop: str = ""
    process_type: ProcessType = "main"
    product_spec: str = ""
    quantity: float | None = None
    quantity_source: QuantitySource = "manual"
    unit: str = "条"
    unit_price: Decimal | None = None
    confidence: float | None = None
    is_altered: bool = False
    daily_cells: list[EditableDailyCellInput] = Field(default_factory=list)
    resolved_flags: list[str] = Field(default_factory=list)
    note: str | None = None


class EditableSheetInput(BaseModel):
    sheet_no: str | None = None
    product_name_raw: str | None = None
    price_field_text_raw: str | None = None
    extra_specs: list[dict[str, Any]] = Field(default_factory=list)
    normalized_product: str | None = None
    main_unit_price: Decimal | None = None
    date_columns: list[dict[str, Any]] = Field(default_factory=list)
    upper_grand_total: float | None = None
    resolved_sheet_flags: list[str] = Field(default_factory=list)
    ocr_failed: bool = False
    low_resolution: bool = False
    records: list[EditableRecordInput] = Field(default_factory=list)


class SheetValidationResult(BaseModel):
    sheet_no: str | None = None
    sheet_flags: list[FlagItem] = Field(default_factory=list)
    record_flags: dict[int, list[FlagItem]] = Field(default_factory=dict)
    records: list[ReconciledRecord] = Field(default_factory=list)
    date_columns: list[dict[str, Any]] = Field(default_factory=list)
    triage_status: TriageStatus
    auto_verify_eligible: bool
    error_count: int = 0
    warning_count: int = 0
    unresolved_error_count: int = 0
    unresolved_warning_count: int = 0
    process_sums: dict[str, float | None] = Field(default_factory=dict)
