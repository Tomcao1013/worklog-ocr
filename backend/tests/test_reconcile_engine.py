from decimal import Decimal

from app.services.ocr.schema import (
    DailyCellExtraction,
    DateColumnHeader,
    ExtraSpecAnnotation,
    RawSheetExtraction,
    RedInkCandidate,
    RowExtraction,
    SheetHeaderExtraction,
    TextValueField,
)
from app.services.reconcile import (
    EditableDailyCellInput,
    EditableRecordInput,
    EditableSheetInput,
    MasterAliasRule,
    MasterDataContext,
    MasterEmployee,
    MasterPieceRate,
    reconcile_extracted_sheet,
    resolve_authoritative_quantity,
    revalidate_sheet_state,
)


def _sample_master() -> MasterDataContext:
    emp_codes = ["400", "401", "503", "504", "505", "506", "514", "516", "524", "526", "542", "545"]
    return MasterDataContext(
        employees_by_code={
            code: MasterEmployee(emp_code=code, name=f"员工{code}", workshop="毛条车间", is_active=True)
            for code in emp_codes
        },
        piece_rates=[
            MasterPieceRate(product_key="撕片", process_type="main", unit_price=Decimal("2.3000")),
            MasterPieceRate(product_key="撕片", process_type="chemao", unit_price=Decimal("0.5700")),
            MasterPieceRate(product_key="撕片", process_type="chengmao", unit_price=Decimal("0.0700")),
            MasterPieceRate(
                product_key="半绒18克加车好1条鸵鸟毛", process_type="main", unit_price=Decimal("2.1200")
            ),
            MasterPieceRate(
                product_key="半绒18克加车好1条鸵鸟毛", process_type="chemao", unit_price=Decimal("0.6000")
            ),
            MasterPieceRate(
                product_key="半绒18克加车好1条鸵鸟毛", process_type="chengmao", unit_price=Decimal("0.0700")
            ),
            MasterPieceRate(
                product_key="55-60支 8-15cm 鸵鸟毛贴边胶带", process_type="main", unit_price=Decimal("2.5000")
            ),
        ],
        alias_rules=[
            MasterAliasRule(raw_pattern="52克/2码 净毛34克 车3道", canonical_value="撕片", priority=120),
            MasterAliasRule(
                raw_pattern="半绒18克 加车好1条鸵鸟毛", canonical_value="半绒18克加车好1条鸵鸟毛", priority=120
            ),
            MasterAliasRule(
                raw_pattern="55-60支.*8-15cm.*鸵鸟毛贴边胶带",
                canonical_value="55-60支 8-15cm 鸵鸟毛贴边胶带",
                priority=120,
            ),
        ],
    )


def _flag_codes(flags) -> set[str]:
    return {f.code for f in flags}


def test_sample_0018537_reconciliation():
    date_cols = [
        DateColumnHeader(col_index=1, raw_text="13日", day_number=13),
        DateColumnHeader(col_index=2, raw_text="14日", day_number=14),
        DateColumnHeader(col_index=3, raw_text="15日", day_number=15),
        DateColumnHeader(col_index=4, raw_text="16日", day_number=16),
        DateColumnHeader(col_index=5, raw_text="17日", day_number=17),
        DateColumnHeader(col_index=6, raw_text="18日", day_number=18),
        DateColumnHeader(col_index=7, raw_text="19日", day_number=19),
        DateColumnHeader(col_index=8, raw_text="20日", day_number=20),
        DateColumnHeader(col_index=9, raw_text="22日", day_number=22),
        DateColumnHeader(col_index=10, raw_text="3日", day_number=3),
    ]
    extracted = RawSheetExtraction(
        sheet_no_raw="No 0018537",
        document_confidence=0.96,
        header=SheetHeaderExtraction(
            product_name_raw="",
            price_field_text_raw="52克/2码 净毛34克 车3道",
            date_columns=date_cols,
            upper_grand_total=TextValueField(raw_text="3984", value=3984, confidence=0.97),
        ),
        red_ink_candidates=[
            RedInkCandidate(text_raw="No 0018537", numeric_value=None, zone="spec_or_other"),
            RedInkCandidate(text_raw="2^30", numeric_value=2.30, zone="header_or_title", confidence=0.96),
            RedInkCandidate(
                text_raw="0.57",
                numeric_value=0.57,
                zone="bottom_process",
                has_brace=True,
                linked_row_refs=["516车", "526车", "506 车"],
                confidence=0.95,
            ),
            RedInkCandidate(
                text_raw="0.07",
                numeric_value=0.07,
                zone="bottom_process",
                has_brace=False,
                linked_row_refs=["504称"],
                confidence=0.95,
            ),
        ],
        rows=[
            # Block 1
            RowExtraction(
                row_seq=1,
                section="upper_main",
                block_index=1,
                emp_label_raw="506",
                daily_cells=[DailyCellExtraction(col_index=1, raw_text="189", value=189, confidence=0.96)],
                row_total=TextValueField(raw_text="189", value=189, confidence=0.97),
            ),
            RowExtraction(
                row_seq=2,
                section="upper_main",
                block_index=1,
                emp_label_raw="514",
                daily_cells=[DailyCellExtraction(col_index=1, raw_text="311", value=311, confidence=0.96)],
                row_total=TextValueField(raw_text="311", value=311, confidence=0.97),
            ),
            RowExtraction(
                row_seq=3,
                section="upper_main",
                block_index=1,
                emp_label_raw="400",
                daily_cells=[DailyCellExtraction(col_index=2, raw_text="500", value=500, confidence=0.96)],
                row_total=TextValueField(raw_text="500", value=500, confidence=0.97),
            ),
            RowExtraction(
                row_seq=4,
                section="upper_main",
                block_index=1,
                emp_label_raw="401",
                daily_cells=[DailyCellExtraction(col_index=2, raw_text="500", value=500, confidence=0.96)],
                row_total=TextValueField(raw_text="500", value=500, confidence=0.97),
            ),
            # Block 2
            RowExtraction(
                row_seq=5,
                section="upper_main",
                block_index=2,
                emp_label_raw="503",
                daily_cells=[DailyCellExtraction(col_index=3, raw_text="600", value=600, confidence=0.96)],
                row_total=TextValueField(raw_text="600", value=600, confidence=0.97),
            ),
            RowExtraction(
                row_seq=6,
                section="upper_main",
                block_index=2,
                emp_label_raw="504",
                daily_cells=[DailyCellExtraction(col_index=4, raw_text="600", value=600, confidence=0.96)],
                row_total=TextValueField(raw_text="600", value=600, confidence=0.97),
            ),
            RowExtraction(
                row_seq=7,
                section="upper_main",
                block_index=2,
                emp_label_raw="505",
                daily_cells=[DailyCellExtraction(col_index=5, raw_text="600", value=600, confidence=0.96)],
                row_total=TextValueField(raw_text="600", value=600, confidence=0.97),
            ),
            RowExtraction(
                row_seq=8,
                section="upper_main",
                block_index=2,
                emp_label_raw="545",
                daily_cells=[DailyCellExtraction(col_index=6, raw_text="684", value=684, confidence=0.96)],
                row_total=TextValueField(raw_text="684", value=684, confidence=0.97),
            ),
            # Bottom process
            RowExtraction(
                row_seq=9,
                section="bottom_process",
                emp_label_raw="516车",
                daily_cells=[DailyCellExtraction(col_index=7, raw_text="923", value=923, confidence=0.95)],
                row_total=TextValueField(raw_text="923", value=923, confidence=0.95),
            ),
            RowExtraction(
                row_seq=10,
                section="bottom_process",
                emp_label_raw="526车",
                daily_cells=[DailyCellExtraction(col_index=8, raw_text="853", value=853, confidence=0.95)],
                row_total=TextValueField(raw_text="853", value=853, confidence=0.95),
            ),
            RowExtraction(
                row_seq=11,
                section="bottom_process",
                emp_label_raw="506车",
                daily_cells=[DailyCellExtraction(col_index=9, raw_text="2208", value=2208, confidence=0.95)],
                row_total=TextValueField(raw_text="2208", value=2208, confidence=0.95),
            ),
            RowExtraction(
                row_seq=12,
                section="bottom_process",
                emp_label_raw="504称",
                daily_cells=[
                    DailyCellExtraction(col_index=1, raw_text="2000", value=2000, confidence=0.95),
                    DailyCellExtraction(col_index=2, raw_text="1900", value=1900, confidence=0.95),
                ],
                row_total=TextValueField(raw_text="3984", value=3984, confidence=0.95),
            ),
        ],
    )

    result = reconcile_extracted_sheet(extracted, _sample_master())

    assert result.sheet_no == "0018537"
    assert result.normalized_product == "撕片"
    assert result.main_unit_price == Decimal("2.30")

    by_label = {r.emp_label_raw: r for r in result.records}
    assert by_label["506"].block_index == 1
    assert by_label["401"].block_index == 1
    assert by_label["503"].block_index == 2
    assert by_label["545"].block_index == 2
    assert by_label["506"].amount == Decimal("434.70")
    assert by_label["506"].staff_name == "员工506"

    for lbl in ("516车", "526车", "506车"):
        assert by_label[lbl].process_type == "chemao"
        assert by_label[lbl].unit_price == Decimal("0.57")
        assert "PRICE_INFERRED_BY_PROCESS" not in _flag_codes(by_label[lbl].flags)

    assert by_label["504称"].process_type == "chengmao"
    assert by_label["504称"].unit_price == Decimal("0.07")
    assert "ROW_SUM_MISMATCH" in _flag_codes(by_label["504称"].flags)

    col10 = next(c for c in result.date_columns if c["col_index"] == 10)
    assert col10["day_number"] == 3  # original NOT mutated
    assert col10["suggested_day"] == 23

    date_flags = [f for f in result.sheet_flags if f.code == "DATE_SEQ_ANOMALY"]
    assert len(date_flags) == 1
    assert date_flags[0].severity == "info"
    assert date_flags[0].suggested_value == 23

    assert "CROSS_PROCESS_DIFF" not in _flag_codes(result.sheet_flags)
    assert "GRAND_TOTAL_MISMATCH" not in _flag_codes(result.sheet_flags)
    # 504称 has ROW_SUM_MISMATCH warning -> yellow (not red)
    assert result.triage_status == "yellow"
    assert result.auto_verify_eligible is False


def test_sample_0018730_altered_and_cross_process_diff():
    extracted = RawSheetExtraction(
        sheet_no_raw="No 0018730",
        document_confidence=0.95,
        header=SheetHeaderExtraction(
            product_name_raw="半绒18克",
            price_field_text_raw="加车好1条鸵鸟毛",
            upper_grand_total=TextValueField(raw_text="1047", value=1047, is_altered=True, confidence=0.92),
        ),
        red_ink_candidates=[
            RedInkCandidate(text_raw="2.12", numeric_value=2.12, zone="header_or_title", confidence=0.97),
            RedInkCandidate(
                text_raw="0.60",
                numeric_value=0.60,
                zone="bottom_process",
                has_brace=True,
                linked_row_refs=["516车", "526车"],
                confidence=0.96,
            ),
            RedInkCandidate(
                text_raw="0.07",
                numeric_value=0.07,
                zone="bottom_process",
                linked_row_refs=["504称"],
                confidence=0.96,
            ),
        ],
        rows=[
            RowExtraction(
                row_seq=1,
                section="upper_main",
                emp_label_raw="503",
                daily_cells=[
                    DailyCellExtraction(col_index=5, raw_text="84->94", value=94, is_altered=True, confidence=0.88),
                    DailyCellExtraction(col_index=6, raw_text="112", value=112, confidence=0.95),
                ],
                row_total=TextValueField(raw_text="206", value=206, confidence=0.95),
            ),
            RowExtraction(
                row_seq=2,
                section="upper_main",
                emp_label_raw="545",
                daily_cells=[DailyCellExtraction(col_index=6, raw_text="841", value=841, confidence=0.95)],
                row_total=TextValueField(raw_text="841", value=841, confidence=0.95),
            ),
            RowExtraction(
                row_seq=3,
                section="bottom_process",
                emp_label_raw="516车",
                daily_cells=[DailyCellExtraction(col_index=6, raw_text="525", value=525, confidence=0.95)],
                row_total=TextValueField(raw_text="525", value=525, confidence=0.95),
            ),
            RowExtraction(
                row_seq=4,
                section="bottom_process",
                emp_label_raw="526车",
                daily_cells=[DailyCellExtraction(col_index=6, raw_text="523", value=523, confidence=0.95)],
                row_total=TextValueField(raw_text="523", value=523, confidence=0.95),
            ),
            RowExtraction(
                row_seq=5,
                section="bottom_process",
                emp_label_raw="504称",
                daily_cells=[DailyCellExtraction(col_index=6, raw_text="1047", value=1047, confidence=0.95)],
                row_total=TextValueField(raw_text="1047", value=1047, confidence=0.95),
            ),
        ],
    )

    result = reconcile_extracted_sheet(extracted, _sample_master())

    by_label = {r.emp_label_raw: r for r in result.records}
    assert by_label["503"].is_altered is True
    assert "ALTERED_HANDWRITING" in _flag_codes(by_label["503"].flags)

    # Ensure 1048 was NOT silently mutated to 1047
    assert by_label["516车"].quantity + by_label["526车"].quantity == 1048
    assert by_label["504称"].quantity == 1047

    diff_flags = [f for f in result.sheet_flags if f.code == "CROSS_PROCESS_DIFF"]
    assert len(diff_flags) == 1
    assert diff_flags[0].severity == "warning"
    assert diff_flags[0].meta["main_sum"] == 1047
    assert diff_flags[0].meta["chemao_sum"] == 1048
    assert diff_flags[0].meta["chengmao_sum"] == 1047
    assert result.triage_status == "yellow"


def test_sample_0017305_in_grid_red_price_and_fallback_sum():
    # 12 rows totaling 667 with row_total=None; row 71 has an in-grid red 2.50 price
    specs = [
        ("71", 50, True),
        ("72", 60, False),
        ("73", 55, False),
        ("74", 45, False),
        ("75", 70, False),
        ("80", 52, False),
        ("81", 48, False),
        ("82", 57, False),
        ("101", 60, False),
        ("102", 50, False),
        ("154", 60, False),
        ("155", 60, False),
    ]
    assert sum(qty for _, qty, _ in specs) == 667

    rows = []
    for idx, (code, qty, has_red_price) in enumerate(specs, start=1):
        cells = [DailyCellExtraction(col_index=1, raw_text=str(qty), value=qty, confidence=0.95)]
        if has_red_price:
            cells.append(
                DailyCellExtraction(col_index=3, raw_text="2.50", value=2.50, is_red_ink=True, confidence=0.96)
            )
        rows.append(
            RowExtraction(
                row_seq=idx,
                section="upper_main",
                emp_label_raw=code,
                daily_cells=cells,
                row_total=None,
            )
        )

    extracted = RawSheetExtraction(
        sheet_no_raw="No 0017305",
        document_confidence=0.95,
        header=SheetHeaderExtraction(
            product_name_raw="55-60支",
            price_field_text_raw="鸵鸟毛贴边胶带 1米/条",
            extra_spec_annotations=[ExtraSpecAnnotation(text_raw="8-15cm", is_red_ink=True)],
            upper_grand_total=None,
        ),
        red_ink_candidates=[
            RedInkCandidate(text_raw="8-15cm", numeric_value=8.0, zone="spec_or_other"),
            RedInkCandidate(text_raw="2.50", numeric_value=2.50, zone="in_grid", confidence=0.96),
        ],
        rows=rows,
    )

    result = reconcile_extracted_sheet(extracted, _sample_master())

    assert result.sheet_no == "0017305"
    assert result.normalized_product == "55-60支 8-15cm 鸵鸟毛贴边胶带"
    assert result.main_unit_price == Decimal("2.50")
    assert "SUSPICIOUS_PRICE" not in _flag_codes(result.sheet_flags)
    assert "GRAND_TOTAL_MISSING" not in _flag_codes(result.sheet_flags)  # single-day photo

    assert len(result.records) == 12
    assert sum(r.quantity for r in result.records) == 667
    for rec in result.records:
        assert rec.quantity_source == "daily_sum_fallback"
        codes = _flag_codes(rec.flags)
        assert "MISSING_ROW_TOTAL" not in codes  # single-day rows need no row total
        unknown_flags = [f for f in rec.flags if f.code == "UNKNOWN_EMP_ID"]
        assert len(unknown_flags) == 1
        assert unknown_flags[0].severity == "warning"
        assert not any(f.severity == "error" for f in rec.flags)

    # Specifically verify red 2.50 did NOT enter 71's yield sum
    rec_71 = next(r for r in result.records if r.staff_code == "71")
    assert rec_71.quantity == 50
    assert rec_71.unit_price == Decimal("2.50")
    assert rec_71.amount == Decimal("125.00")

    assert result.triage_status == "yellow"
    assert result.auto_verify_eligible is False


def test_missing_row_total_only_flagged_for_multi_day_rows():
    one_day = [DailyCellExtraction(col_index=1, raw_text="50", value=50)]
    two_days = one_day + [DailyCellExtraction(col_index=2, raw_text="30", value=30)]

    qty, source, flags = resolve_authoritative_quantity(None, one_day)
    assert (qty, source) == (50, "daily_sum_fallback")
    assert "MISSING_ROW_TOTAL" not in _flag_codes(flags)

    qty, source, flags = resolve_authoritative_quantity(None, two_days)
    assert (qty, source) == (80, "daily_sum_fallback")
    assert "MISSING_ROW_TOTAL" in _flag_codes(flags)

    def record(row_index: int, cells: list[float]) -> EditableRecordInput:
        return EditableRecordInput(
            row_index=row_index,
            section="upper_main",
            staff_code="506",
            staff_name="员工506",
            workshop="毛条车间",
            process_type="main",
            quantity=sum(cells),
            quantity_source="daily_sum_fallback",
            unit_price=Decimal("2.30"),
            daily_cells=[
                EditableDailyCellInput(col_index=i, value=v) for i, v in enumerate(cells, start=1)
            ],
        )

    val = revalidate_sheet_state(
        EditableSheetInput(
            sheet_no="0019002",
            normalized_product="撕片",
            main_unit_price=Decimal("2.30"),
            records=[record(0, [50]), record(1, [50, 30])],
        ),
        _sample_master(),
    )
    assert "MISSING_ROW_TOTAL" not in _flag_codes(val.records[0].flags)
    assert "MISSING_ROW_TOTAL" in _flag_codes(val.records[1].flags)
    assert "GRAND_TOTAL_MISSING" in _flag_codes(val.sheet_flags)

    single_day = revalidate_sheet_state(
        EditableSheetInput(
            sheet_no="0019003",
            normalized_product="撕片",
            main_unit_price=Decimal("2.30"),
            records=[record(0, [50]), record(1, [30])],
        ),
        _sample_master(),
    )
    assert "GRAND_TOTAL_MISSING" not in _flag_codes(single_day.sheet_flags)


def test_green_sheet_auto_verified_and_duplicate_and_price_conflict():
    master = _sample_master()

    # 1. Clean green sheet (DATE_SEQ_ANOMALY info flag must NOT turn it yellow)
    green_ext = RawSheetExtraction(
        sheet_no_raw="No 0018999",
        document_confidence=0.98,
        header=SheetHeaderExtraction(
            product_name_raw="",
            price_field_text_raw="52克/2码 净毛34克 车3道",
            date_columns=[
                DateColumnHeader(col_index=1, raw_text="22日", day_number=22),
                DateColumnHeader(col_index=2, raw_text="3日", day_number=3),
            ],
            upper_grand_total=TextValueField(raw_text="100", value=100, confidence=0.98),
        ),
        red_ink_candidates=[
            RedInkCandidate(text_raw="2.30", numeric_value=2.30, zone="header_or_title", confidence=0.99)
        ],
        rows=[
            RowExtraction(
                row_seq=1,
                section="upper_main",
                emp_label_raw="506",
                daily_cells=[DailyCellExtraction(col_index=1, raw_text="100", value=100, confidence=0.98)],
                row_total=TextValueField(raw_text="100", value=100, confidence=0.98),
            )
        ],
    )
    green = reconcile_extracted_sheet(green_ext, master)
    assert green.triage_status == "green"
    assert green.auto_verify_eligible is True
    assert any(f.code == "DATE_SEQ_ANOMALY" and f.severity == "info" for f in green.sheet_flags)

    # 2. Price conflict + duplicate sheet_no + duplicate entry
    master_dup = master.model_copy(
        update={
            "existing_sheet_nos": {"0018999": ["SUB-20261219-001"]},
            "existing_entry_keys": {("0018999", "506", "main", Decimal("2.25"))},
        }
    )
    conflict_ext = green_ext.model_copy(
        update={
            "red_ink_candidates": [
                RedInkCandidate(text_raw="2.25", numeric_value=2.25, zone="header_or_title", confidence=0.98)
            ]
        }
    )
    conflict = reconcile_extracted_sheet(conflict_ext, master_dup)
    assert "DUPLICATE_SHEET_NO" in _flag_codes(conflict.sheet_flags)
    rec0 = conflict.records[0]
    assert "DUPLICATE_ENTRY" in _flag_codes(rec0.flags)
    pc_flags = [f for f in rec0.flags if f.code == "PRICE_CONFLICT"]
    assert len(pc_flags) == 1
    assert pc_flags[0].severity == "info"
    assert Decimal(str(pc_flags[0].suggested_value)) == Decimal("2.30")
    assert conflict.triage_status == "yellow"

    # 3. revalidate_sheet_state: Decimal calc, blank name never error, roster auto-fill,
    # resolved warnings clear yellow, errors remain blocking even if in resolved_flags.
    sheet_in = EditableSheetInput(
        sheet_no="0019001",
        normalized_product="撕片",
        main_unit_price=Decimal("2.25"),
        upper_grand_total=100,
        records=[
            EditableRecordInput(
                row_index=0,
                section="upper_main",
                staff_code="506",
                staff_name="",  # blank -> auto-filled from roster
                workshop="",
                process_type="main",
                quantity=100,
                unit_price=Decimal("2.25"),  # conflicts with 2.30
                daily_cells=[EditableDailyCellInput(col_index=1, value=100)],
            ),
            EditableRecordInput(
                row_index=1,
                section="upper_main",
                staff_code="999",  # unknown emp -> warning only, blank name NEVER error
                staff_name="",
                process_type="main",
                quantity=0,
                unit_price=Decimal("2.30"),
                resolved_flags=["UNKNOWN_EMP_ID"],
            ),
        ],
    )
    val = revalidate_sheet_state(sheet_in, master)
    assert val.records[0].staff_name == "员工506"
    assert val.records[0].workshop == "毛条车间"
    assert val.records[0].amount == Decimal("225.00")
    assert "PRICE_CONFLICT" in _flag_codes(val.records[0].flags)
    assert val.records[1].staff_name == ""
    assert not any(f.severity == "error" for f in val.records[1].flags)
    assert val.error_count == 0
    assert val.warning_count == 1  # UNKNOWN_EMP_ID only
    assert val.unresolved_warning_count == 0
    assert val.triage_status == "green"
    assert val.auto_verify_eligible is True

    # Errors cannot be dismissed via resolved_flags
    err_in = EditableSheetInput(
        sheet_no="",
        normalized_product="撕片",
        resolved_sheet_flags=["MISSING_SHEET_NO"],
        records=[
            EditableRecordInput(
                row_index=0,
                section="upper_main",
                staff_code="506",
                process_type="main",
                quantity=-5,
                unit_price=Decimal("2.30"),
                resolved_flags=["INVALID_QUANTITY"],
            )
        ],
    )
    err_val = revalidate_sheet_state(err_in, master)
    assert err_val.triage_status == "red"
    assert err_val.auto_verify_eligible is False
    assert err_val.error_count >= 2


def test_missing_master_rate_is_info_and_keeps_sheet_green():
    master = _sample_master()
    master.piece_rates.clear()
    sheet_in = EditableSheetInput(
        sheet_no="0019001",
        normalized_product="撕片",
        main_unit_price=Decimal("2.30"),
        upper_grand_total=100,
        records=[
            EditableRecordInput(
                row_index=0,
                section="upper_main",
                staff_code="506",
                staff_name="员工506",
                workshop="毛条车间",
                process_type="main",
                quantity=100,
                unit_price=Decimal("2.30"),
                daily_cells=[EditableDailyCellInput(col_index=1, value=100)],
            )
        ],
    )

    val = revalidate_sheet_state(sheet_in, master)

    assert any(f.code == "RATE_NOT_IN_MASTER" and f.severity == "info" for f in val.records[0].flags)
    assert val.triage_status == "green"
    assert val.warning_count == 0
