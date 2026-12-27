import re
from collections.abc import Sequence
from decimal import Decimal
from typing import Any

from app.services.ocr.schema import RawSheetExtraction, RedInkCandidate
from app.services.reconcile.arithmetic_checks import (
    check_sheet_arithmetic,
    compute_amount,
    resolve_authoritative_quantity,
    sum_valid_daily_cells,
    validate_quantity_and_price,
)
from app.services.reconcile.employee_matcher import (
    is_valid_staff_code,
    match_employee,
    parse_emp_label,
    resolve_product_spec,
)
from app.services.reconcile.price_arbiter import (
    _infer_candidate_process_type,
    arbitrate_bottom_process_prices,
    arbitrate_main_price,
    check_price_against_master,
    clean_price_decimal,
    filter_price_candidates,
    normalize_label_ref,
    to_price_decimal,
)
from app.services.reconcile.sheet_parser import (
    check_date_sequence,
    combine_and_normalize_spec,
    extract_sheet_no,
)
from app.services.reconcile.types import (
    EditableSheetInput,
    FlagItem,
    MasterDataContext,
    ProcessType,
    ReconciledDailyCell,
    ReconciledRecord,
    ReconciledSheet,
    SheetValidationResult,
    TriageStatus,
)

_SHEET_NO_STRICT_RE = re.compile(r"^\d{6,8}$")


def _check_duplicate_sheet_no(
    sheet_no: str | None,
    existing_sheet_nos: dict[str, list[str]] | set[str],
) -> list[FlagItem]:
    if not sheet_no:
        return []
    if isinstance(existing_sheet_nos, dict):
        sub_nos = existing_sheet_nos.get(sheet_no)
        if sub_nos:
            return [
                FlagItem(
                    code="DUPLICATE_SHEET_NO",
                    severity="warning",
                    field="sheet_no",
                    message=f"单号 {sheet_no} 已存在于其他提交批次",
                    meta={"sheet_no": sheet_no, "existing_submissions": [
                        {"submission_no": no, "can_view": False} for no in sub_nos
                    ]},
                )
            ]
    elif sheet_no in existing_sheet_nos:
        return [
            FlagItem(
                code="DUPLICATE_SHEET_NO",
                severity="warning",
                field="sheet_no",
                message=f"单号 {sheet_no} 已存在于其他提交批次",
                meta={"sheet_no": sheet_no, "existing_submissions": []},
            )
        ]
    return []


def _normalize_entry_key(
    sheet_no: str | None,
    staff_code: str,
    process_type: str,
    unit_price: Decimal | None,
) -> tuple[str, str, str, Decimal] | None:
    if not sheet_no or not staff_code or unit_price is None:
        return None
    return (sheet_no, staff_code, process_type, clean_price_decimal(unit_price))


def _compute_triage_status(
    sheet_flags: Sequence[FlagItem],
    record_flags_list: Sequence[Sequence[FlagItem]],
    *,
    resolved_sheet_flags: set[str] | None = None,
    resolved_record_flags: Sequence[set[str]] | None = None,
) -> tuple[TriageStatus, int, int, int, int]:
    """Return (triage_status, error_count, warning_count, unresolved_errors, unresolved_warnings)."""
    r_sheet = resolved_sheet_flags or set()
    error_count = 0
    warning_count = 0
    unresolved_warnings = 0

    for f in sheet_flags:
        if f.severity == "error":
            error_count += 1
        elif f.severity == "warning":
            warning_count += 1
            if f.code not in r_sheet:
                unresolved_warnings += 1

    for idx, flags in enumerate(record_flags_list):
        r_rec = (
            resolved_record_flags[idx]
            if resolved_record_flags is not None and idx < len(resolved_record_flags)
            else set()
        )
        for f in flags:
            if f.severity == "error":
                error_count += 1
            elif f.severity == "warning":
                warning_count += 1
                if f.code not in r_rec:
                    unresolved_warnings += 1

    unresolved_errors = error_count  # Errors can never be dismissed via resolved_flags
    if unresolved_errors > 0:
        status: TriageStatus = "red"
    elif unresolved_warnings > 0:
        status = "yellow"
    else:
        status = "green"

    return status, error_count, warning_count, unresolved_errors, unresolved_warnings


def _check_workload_high(
    upper_sum: float | None,
    workload_high_warning_threshold: float,
) -> list[FlagItem]:
    if upper_sum is not None and upper_sum > workload_high_warning_threshold:
        return [
            FlagItem(
                code="WORKLOAD_HIGH_WARNING",
                severity="warning",
                field="upper_grand_total",
                message=(
                    f"单页上表产量合计（{upper_sum:g}）超过预警阈值"
                    f"（{workload_high_warning_threshold:g}），请核对原图"
                ),
                meta={
                    "upper_sum": upper_sum,
                    "threshold": workload_high_warning_threshold,
                },
            )
        ]
    return []


# Evidence belongs to initial OCR only, not the shared revalidation models.
class OCRRecord(ReconciledRecord):
    ocr_evidence: dict[str, Any]


class OCRSheet(ReconciledSheet):
    records: list[OCRRecord]
    ocr_evidence: dict[str, Any]


def _price_evidence(
    price: Decimal | None, flags: list[FlagItem], candidates: list[RedInkCandidate],
    valid_ids: set[int], *, bottom_row: tuple[str, ProcessType] | None = None,
) -> dict[str, Any]:
    source = "red_ink" if price is not None else "missing"
    arbitration: dict[str, Any] = {}
    if price is not None:
        arbitration["selected"] = str(price)
    for flag in flags:
        if flag.code == "PRICE_INFERRED_BY_PROCESS":
            source = "process_inferred" if bottom_row else "master_rate"
        elif flag.code == "MULTIPLE_MAIN_PRICES" and flag.meta:
            arbitration.update(flag.meta)
    observations = []
    for cand in candidates:
        reason = None
        if cand.zone == "spec_or_other":
            reason = "规格区数字已排除"
        elif id(cand) not in valid_ids:
            reason = "价格超出合理范围或非单价数字"
        elif bottom_row is None:
            if cand.zone not in ("header_or_title", "in_grid"):
                reason = "非当前工序"
        else:
            label, process = bottom_row
            linked = normalize_label_ref(label) in {normalize_label_ref(r) for r in cand.linked_row_refs}
            inferred = source == "process_inferred" and _infer_candidate_process_type(cand) == process
            if cand.zone != "bottom_process" or not (linked or inferred):
                reason = "非当前工序"
        observations.append({**cand.model_dump(exclude_none=True), "applicable": reason is None,
                             "exclude_reason": reason})
    arbitration["applicable_candidates"] = [c for c in observations if c["applicable"]]
    return {"price_source": source, "price_arbitration": arbitration, "red_ink_candidates": observations}


def reconcile_extracted_sheet(
    extracted: RawSheetExtraction,
    master: MasterDataContext,
    preprocess_meta: dict[str, Any] | None = None,
    low_conf_threshold: float = 0.85,
    default_unit: str = "条",
    *,
    workload_high_warning_threshold: float = 500.0,
    max_reasonable_price: float = 50.0,
    price_tolerance: float = 0.01,
    qty_tolerance: float = 0.01,
    auto_verify_green: bool = True,
    auto_rotated_cw: int = 0,
) -> OCRSheet:
    """Reconcile a raw L2 extraction payload into a validated L3 ReconciledSheet."""
    sheet_flags: list[FlagItem] = []

    if preprocess_meta and preprocess_meta.get("low_resolution"):
        sheet_flags.append(
            FlagItem(
                code="LOW_RESOLUTION",
                severity="warning",
                field="image",
                message="图片分辨率偏低，建议肉眼核对清晰度或重新拍摄",
            )
        )

    sheet_no = extract_sheet_no(extracted.sheet_no_raw, extracted.red_ink_candidates)
    if sheet_no is None:
        sheet_flags.append(
            FlagItem(
                code="MISSING_SHEET_NO",
                severity="error",
                field="sheet_no",
                message="未提取到合法 6–8 位单号，请在单据头手工填写",
            )
        )

    date_columns, date_flags = check_date_sequence(extracted.header.date_columns)
    sheet_flags.extend(date_flags)
    date_col_map = {int(c["col_index"]): c for c in date_columns if "col_index" in c}

    extra_specs_dicts = [s.model_dump() for s in extracted.header.extra_spec_annotations]
    spec_combined_raw, normalized_product, spec_flags = combine_and_normalize_spec(
        extracted.header.product_name_raw,
        extracted.header.price_field_text_raw,
        extracted.header.extra_spec_annotations,
        master.alias_rules,
    )
    sheet_flags.extend(spec_flags)

    valid_candidates, suspicious_flags = filter_price_candidates(
        extracted.red_ink_candidates,
        max_reasonable_price=max_reasonable_price,
    )
    sheet_flags.extend(suspicious_flags)

    main_unit_price, main_price_flags = arbitrate_main_price(
        valid_candidates,
        normalized_product,
        master.piece_rates,
    )
    sheet_flags.extend(main_price_flags)
    valid_ids = {id(c) for c, _ in valid_candidates}
    main_evidence = _price_evidence(main_unit_price, main_price_flags, extracted.red_ink_candidates, valid_ids)

    # Pass 1: parse employee labels and match roster
    parsed_rows: list[tuple[str, ProcessType, str, str, list[FlagItem]]] = []
    bottom_rows: list[tuple[int, str, ProcessType]] = []
    for idx, row in enumerate(extracted.rows):
        staff_code, process_type, emp_flags = parse_emp_label(
            row.emp_label_raw, row.section, master.employees_by_code
        )
        staff_name, workshop, roster_flags = match_employee(staff_code, master.employees_by_code)
        parsed_rows.append((staff_code, process_type, staff_name, workshop, emp_flags + roster_flags))
        if row.section == "bottom_process":
            bottom_rows.append((idx, row.emp_label_raw, process_type))

    bottom_price_map, bottom_sheet_flags, bottom_row_flags = arbitrate_bottom_process_prices(
        valid_candidates,
        bottom_rows,
    )
    sheet_flags.extend(bottom_sheet_flags)

    # Normalized existing entry keys set
    existing_keys = {
        (s, c, p, clean_price_decimal(pr)) for (s, c, p, pr) in master.existing_entry_keys
    }
    seen_keys: set[tuple[str, str, str, Decimal]] = set()

    # Pass 2: assemble reconciled records
    records: list[OCRRecord] = []
    for idx, row in enumerate(extracted.rows):
        staff_code, process_type, staff_name, workshop, row_flags = parsed_rows[idx]
        flags: list[FlagItem] = list(row_flags)
        flags.extend(bottom_row_flags.get(idx, []))

        reconciled_cells: list[ReconciledDailyCell] = []
        for cell in row.daily_cells:
            col_info = date_col_map.get(cell.col_index)
            reconciled_cells.append(
                ReconciledDailyCell(
                    col_index=cell.col_index,
                    day_number=col_info.get("day_number") if col_info else None,
                    date_header_raw=col_info.get("raw_text") if col_info else None,
                    raw_text=cell.raw_text,
                    value=cell.value,
                    is_altered=cell.is_altered,
                    is_red_ink=cell.is_red_ink,
                    confidence=cell.confidence,
                )
            )

        quantity, quantity_source, qty_flags = resolve_authoritative_quantity(
            row.row_total,
            row.daily_cells,
            qty_tolerance=qty_tolerance,
        )
        flags.extend(qty_flags)

        raw_price = bottom_price_map.get(idx) if row.section == "bottom_process" else main_unit_price
        unit_price = clean_price_decimal(raw_price) if raw_price is not None else None

        flags.extend(validate_quantity_and_price(quantity, unit_price, check_quantity=False))
        flags.extend(
            check_price_against_master(
                unit_price,
                normalized_product,
                process_type,
                workshop,
                master.piece_rates,
                price_tolerance=price_tolerance,
            )
        )

        is_altered = bool(row.row_total and row.row_total.is_altered) or any(
            c.is_altered for c in row.daily_cells
        )
        if is_altered:
            flags.append(
                FlagItem(
                    code="ALTERED_HANDWRITING",
                    severity="warning",
                    field="quantity",
                    message="检测到手写涂改痕迹，请对照原图确认最终数值",
                )
            )

        has_parse_error = bool(row.row_total and row.row_total.parse_error) or any(
            c.parse_error for c in row.daily_cells
        )
        if has_parse_error:
            flags.append(
                FlagItem(
                    code="PARSE_ERROR",
                    severity="warning",
                    field="quantity",
                    message="存在无法自动转为数值的字符，请手工修正",
                )
            )

        min_day = min(
            ((c.confidence, c.col_index) for c in row.daily_cells
             if not c.is_red_ink and c.confidence is not None),
            default=(None, None),
        )
        total_conf = row.row_total.confidence if row.row_total else None
        row_conf = min((v for v in (total_conf, min_day[0]) if v is not None),
                       default=extracted.document_confidence)
        if row_conf is not None and row_conf < low_conf_threshold:
            flags.append(
                FlagItem(
                    code="LOW_CONFIDENCE",
                    severity="warning",
                    field="confidence",
                    message=f"识别置信度偏低（{round(row_conf * 100)}%），建议对照原图复核",
                )
            )

        entry_key = _normalize_entry_key(sheet_no, staff_code, process_type, unit_price)
        if entry_key is not None:
            if entry_key in existing_keys or entry_key in seen_keys:
                flags.append(
                    FlagItem(
                        code="DUPLICATE_ENTRY",
                        severity="warning",
                        field="staff_code",
                        message=f"存在重复记录（单号 {sheet_no} / 工号 {staff_code} / {process_type} / 单价 {unit_price}）",
                    )
                )
            seen_keys.add(entry_key)

        amount = compute_amount(quantity, unit_price)
        product_spec = resolve_product_spec(process_type, normalized_product, spec_combined_raw)

        cell_bboxes = {
            str(cell.col_index): cell.bbox_norm for cell in row.daily_cells if cell.bbox_norm is not None
        }
        records.append(
            OCRRecord(
                bbox_norm=row.bbox_norm,
                cell_bboxes=cell_bboxes,
                ocr_evidence={
                    **({"bbox_norm": row.bbox_norm} if row.bbox_norm else {}),
                    **({"cell_bboxes": cell_bboxes} if cell_bboxes else {}),
                    **(_price_evidence(
                        unit_price, bottom_row_flags.get(idx, []), extracted.red_ink_candidates,
                        valid_ids, bottom_row=(row.emp_label_raw, process_type),
                    ) if row.section == "bottom_process" else main_evidence),
                    "quantity_source": quantity_source,
                    "confidence_breakdown": {
                        "min_day_index": min_day[1], "min_day_confidence": min_day[0],
                        "row_total": total_conf, "overall": row_conf,
                    },
                    "section": row.section, "block_index": row.block_index,
                    "raw_label": row.emp_label_raw,
                },
                row_index=idx,
                section=row.section,
                block_index=row.block_index,
                emp_label_raw=row.emp_label_raw,
                staff_code=staff_code,
                staff_name=staff_name,
                workshop=workshop,
                process_type=process_type,
                product_spec=product_spec,
                quantity=quantity,
                quantity_source=quantity_source,
                unit=default_unit,
                unit_price=unit_price,
                amount=amount,
                confidence=row_conf,
                is_altered=is_altered,
                flags=flags,
                daily_cells=reconciled_cells,
                note=row.row_note,
            )
        )

    sheet_flags.extend(_check_duplicate_sheet_no(sheet_no, master.existing_sheet_nos))

    upper_grand_total = (
        extracted.header.upper_grand_total.value if extracted.header.upper_grand_total else None
    )
    upper_grand_total_raw = (
        extracted.header.upper_grand_total.raw_text if extracted.header.upper_grand_total else None
    )
    if extracted.header.upper_grand_total and extracted.header.upper_grand_total.is_altered:
        sheet_flags.append(
            FlagItem(
                code="ALTERED_HANDWRITING",
                severity="warning",
                field="upper_grand_total",
                message="底部总计存在手写涂改痕迹，请对照原图确认",
            )
        )
    if extracted.header.upper_grand_total and extracted.header.upper_grand_total.parse_error:
        sheet_flags.append(
            FlagItem(
                code="PARSE_ERROR",
                severity="warning",
                field="upper_grand_total",
                message="底部总计无法自动转为数值，请手工修正",
            )
        )

    process_sums, arith_flags = check_sheet_arithmetic(
        records,
        upper_grand_total,
        qty_tolerance=qty_tolerance,
    )
    sheet_flags.extend(arith_flags)
    sheet_flags.extend(
        _check_workload_high(process_sums.get("upper_sum"), workload_high_warning_threshold)
    )

    triage_status, _, _, _, _ = _compute_triage_status(sheet_flags, [r.flags for r in records])

    return OCRSheet(
        ocr_evidence={
            **main_evidence,
            "document_confidence": extracted.document_confidence,
            "bottom_total_altered": bool(extracted.header.upper_grand_total and extracted.header.upper_grand_total.is_altered),
            "auto_rotated_cw": auto_rotated_cw,
        },
        sheet_no=sheet_no,
        form_title=extracted.form_title,
        product_name_raw=extracted.header.product_name_raw,
        price_field_text_raw=extracted.header.price_field_text_raw,
        extra_specs=extra_specs_dicts,
        spec_combined_raw=spec_combined_raw,
        normalized_product=normalized_product,
        main_unit_price=main_unit_price,
        date_columns=date_columns,
        upper_grand_total_raw=upper_grand_total_raw,
        upper_grand_total=upper_grand_total,
        records=records,
        sheet_flags=sheet_flags,
        triage_status=triage_status,
        auto_verify_eligible=(triage_status == "green" and auto_verify_green),
        process_sums=process_sums,
    )


def revalidate_sheet_state(
    sheet_input: EditableSheetInput,
    master: MasterDataContext,
    low_conf_threshold: float = 0.85,
    default_unit: str = "条",
    *,
    workload_high_warning_threshold: float = 500.0,
    max_reasonable_price: float = 50.0,
    price_tolerance: float = 0.01,
    qty_tolerance: float = 0.01,
    auto_verify_green: bool = True,
) -> SheetValidationResult:
    """Re-run deterministic L3 validation and enrichment on editable sheet state."""
    del max_reasonable_price  # kept in signature for parity with EffectiveConfig
    sheet_flags: list[FlagItem] = []

    if sheet_input.ocr_failed:
        sheet_flags.append(
            FlagItem(
                code="OCR_FAILED",
                severity="error",
                field="ocr_status",
                message="OCR 识别失败，请点击「重新识别」或手工补录",
            )
        )
    if sheet_input.low_resolution:
        sheet_flags.append(
            FlagItem(
                code="LOW_RESOLUTION",
                severity="warning",
                field="image",
                message="图片分辨率偏低，建议肉眼核对清晰度或重新拍摄",
            )
        )

    raw_sheet_no = (sheet_input.sheet_no or "").strip()
    extracted_no = extract_sheet_no(raw_sheet_no) if raw_sheet_no else None
    sheet_no = extracted_no if extracted_no and _SHEET_NO_STRICT_RE.match(extracted_no) else None
    if sheet_no is None:
        sheet_flags.append(
            FlagItem(
                code="MISSING_SHEET_NO",
                severity="error",
                field="sheet_no",
                message="未填写合法 6–8 位单号",
            )
        )

    date_columns, date_flags = check_date_sequence(sheet_input.date_columns)
    sheet_flags.extend(date_flags)

    normalized_product = (sheet_input.normalized_product or "").strip() or None
    spec_combined_raw = ""
    if normalized_product is None and (
        sheet_input.product_name_raw or sheet_input.price_field_text_raw or sheet_input.extra_specs
    ):
        spec_combined_raw, normalized_product, spec_flags = combine_and_normalize_spec(
            sheet_input.product_name_raw,
            sheet_input.price_field_text_raw,
            sheet_input.extra_specs,
            master.alias_rules,
        )
        sheet_flags.extend(spec_flags)

    existing_keys = {
        (s, c, p, clean_price_decimal(pr)) for (s, c, p, pr) in master.existing_entry_keys
    }
    seen_keys: set[tuple[str, str, str, Decimal]] = set()

    enriched_records: list[ReconciledRecord] = []
    record_flags_map: dict[int, list[FlagItem]] = {}
    resolved_record_sets: list[set[str]] = []

    for idx, rec in enumerate(sheet_input.records):
        flags: list[FlagItem] = []
        raw_code = (rec.staff_code or "").strip()
        raw_label = (rec.emp_label_raw or "").strip()
        process_type: ProcessType = rec.process_type

        if raw_code:
            if is_valid_staff_code(raw_code):
                staff_code = raw_code
            else:
                parsed_code, parsed_proc, emp_flags = parse_emp_label(
                    raw_code, rec.section, master.employees_by_code
                )
                staff_code = parsed_code
                if not emp_flags:
                    process_type = parsed_proc
                flags.extend(emp_flags)
        elif raw_label:
            staff_code, parsed_proc, emp_flags = parse_emp_label(
                raw_label, rec.section, master.employees_by_code
            )
            if not emp_flags:
                process_type = parsed_proc
            flags.extend(emp_flags)
        else:
            staff_code = ""
            flags.append(
                FlagItem(
                    code="INVALID_EMP_LABEL",
                    severity="error",
                    field="emp_label_raw",
                    message="工号不能为空",
                )
            )

        roster_name, roster_workshop, roster_flags = match_employee(
            staff_code, master.employees_by_code
        )
        staff_name = (rec.staff_name or "").strip() or roster_name
        workshop = (rec.workshop or "").strip() or roster_workshop
        flags.extend(roster_flags)

        daily_cells = [
            ReconciledDailyCell(**cell.model_dump()) for cell in rec.daily_cells
        ]
        unit_price = to_price_decimal(rec.unit_price)
        flags.extend(validate_quantity_and_price(rec.quantity, unit_price, check_quantity=True))

        daily_sum, valid_count = sum_valid_daily_cells(daily_cells)
        # A single daily cell is the row total by definition; only multi-day rows need one.
        if rec.quantity_source == "daily_sum_fallback" and valid_count > 1:
            flags.append(
                FlagItem(
                    code="MISSING_ROW_TOTAL",
                    severity="warning",
                    field="quantity",
                    message="合计列缺失，当前使用日格求和兜底",
                )
            )

        if (
            rec.quantity is not None
            and valid_count > 0
            and abs(daily_sum - rec.quantity) > qty_tolerance
        ):
            flags.append(
                FlagItem(
                    code="ROW_SUM_MISMATCH",
                    severity="warning",
                    field="quantity",
                    message=f"日格求和（{daily_sum:g}）与行合计（{rec.quantity:g}）不一致，差值 {daily_sum - rec.quantity:g}",
                    meta={
                        "daily_sum": daily_sum,
                        "row_total": rec.quantity,
                        "diff": round(daily_sum - rec.quantity, 4),
                    },
                )
            )

        flags.extend(
            check_price_against_master(
                unit_price,
                normalized_product,
                process_type,
                workshop,
                master.piece_rates,
                price_tolerance=price_tolerance,
            )
        )

        is_altered = rec.is_altered or any(c.is_altered for c in daily_cells)
        if is_altered:
            flags.append(
                FlagItem(
                    code="ALTERED_HANDWRITING",
                    severity="warning",
                    field="quantity",
                    message="检测到手写涂改痕迹，请对照原图确认最终数值",
                )
            )

        if rec.confidence is not None and rec.confidence < low_conf_threshold:
            flags.append(
                FlagItem(
                    code="LOW_CONFIDENCE",
                    severity="warning",
                    field="confidence",
                    message=f"识别置信度偏低（{round(rec.confidence * 100)}%），建议对照原图复核",
                )
            )

        entry_key = _normalize_entry_key(sheet_no, staff_code, process_type, unit_price)
        if entry_key is not None:
            if entry_key in existing_keys or entry_key in seen_keys:
                flags.append(
                    FlagItem(
                        code="DUPLICATE_ENTRY",
                        severity="warning",
                        field="staff_code",
                        message=f"存在重复记录（单号 {sheet_no} / 工号 {staff_code} / {process_type} / 单价 {unit_price}）",
                    )
                )
            seen_keys.add(entry_key)

        amount = compute_amount(rec.quantity, unit_price)
        product_spec = (rec.product_spec or "").strip() or resolve_product_spec(
            process_type, normalized_product, spec_combined_raw
        )

        enriched_records.append(
            ReconciledRecord(
                row_index=rec.row_index if rec.row_index else idx,
                section=rec.section,
                block_index=rec.block_index,
                emp_label_raw=raw_label or staff_code,
                staff_code=staff_code,
                staff_name=staff_name,
                workshop=workshop,
                process_type=process_type,
                product_spec=product_spec,
                quantity=rec.quantity,
                quantity_source=rec.quantity_source,
                unit=(rec.unit or "").strip() or default_unit,
                unit_price=unit_price,
                amount=amount,
                confidence=rec.confidence,
                is_altered=is_altered,
                flags=flags,
                daily_cells=daily_cells,
                note=rec.note,
            )
        )
        record_flags_map[idx] = flags
        resolved_record_sets.append(set(rec.resolved_flags))

    sheet_flags.extend(_check_duplicate_sheet_no(sheet_no, master.existing_sheet_nos))
    process_sums, arith_flags = check_sheet_arithmetic(
        enriched_records,
        sheet_input.upper_grand_total,
        qty_tolerance=qty_tolerance,
    )
    sheet_flags.extend(arith_flags)
    sheet_flags.extend(
        _check_workload_high(process_sums.get("upper_sum"), workload_high_warning_threshold)
    )

    triage_status, error_count, warning_count, unresolved_errors, unresolved_warnings = (
        _compute_triage_status(
            sheet_flags,
            [r.flags for r in enriched_records],
            resolved_sheet_flags=set(sheet_input.resolved_sheet_flags),
            resolved_record_flags=resolved_record_sets,
        )
    )

    return SheetValidationResult(
        sheet_no=sheet_no,
        sheet_flags=sheet_flags,
        record_flags=record_flags_map,
        records=enriched_records,
        date_columns=date_columns,
        triage_status=triage_status,
        auto_verify_eligible=(triage_status == "green" and auto_verify_green),
        error_count=error_count,
        warning_count=warning_count,
        unresolved_error_count=unresolved_errors,
        unresolved_warning_count=unresolved_warnings,
        process_sums=process_sums,
    )
