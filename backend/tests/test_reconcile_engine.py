import asyncio
import json
from datetime import date
from decimal import Decimal

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.core.config import settings
from app.core.database import Base
from app.models import AppSetting, Employee, Submission, SubmissionImage, User
from app.services.ocr import mock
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
from app.services.ocr_pipeline import run_image_ocr_pipeline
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
from app.services.reconcile.employee_matcher import match_employee, suggest_employees
from app.services.reconcile.sheet_parser import (
    _rule_matches,
    validate_safe_alias_pattern,
)
from app.services.serializers import serialize_record, serialize_submission_detail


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


def test_safe_alias_patterns_and_fullwidth_digits():
    for pattern in ("[abc", "(abc", r"(?=a)", r"(a)\1", "*a", "a**", "a{21}",
                    "a++", "(?i)a", "(a{20}){20}", "a" * 129):
        assert not validate_safe_alias_pattern(pattern)[0], pattern
    assert _rule_matches("[abc", "literal [ABC")
    assert _rule_matches("55-60支.*8-15cm.*鸵鸟毛贴边胶带", "５５-６０支 8-15CM 鸵鸟毛贴边胶带")
    assert _rule_matches(r"^(a\+|[0-9]){2,3}\s\w[^b]+$", "A+２ xcc")
    assert not _rule_matches("b", "a" * 500 + "b")
    assert _rule_matches(r"\d+-\d+支", "５５-６０支")
    assert _rule_matches(r"５５-\d+支", "55-60支")
    assert _rule_matches(r"^\D+$", "撕片")
    assert not _rule_matches(r"^\D+$", "123")
    assert not _rule_matches(r"\S+", "   ")
    assert _rule_matches(r"\W+", "--")
    assert not _rule_matches(r"\W+", "abc")
    assert _rule_matches(r"^[A-Z][\D]\S$", "a撕１")


def test_alias_nfa_overlapping_repetitions():
    from time import perf_counter

    for pattern in ("a*" * 15 + "b", "[a-z]+" * 4 + "!", "(a+)+$", "(a|a)*b"):
        assert validate_safe_alias_pattern(pattern) == (True, None)
        start = perf_counter()
        assert not _rule_matches(pattern, "a" * 499 + "#")
        assert perf_counter() - start < 0.05, pattern


def test_employee_suggestions_are_ranked_active_and_read_only():
    roster = {
        code: MasterEmployee(emp_code=code, name=f"员工{code}", workshop="甲", is_active=code != "501")
        for code in ("806", "516", "506", "504", "503", "501", "999", "508")
    }
    for raw, code in (("5O6", "506"), ("5l6", "516"), ("S06", "506"), ("B06", "806"), ("５０６", "506")):
        assert suggest_employees(raw, roster)[0] == {
            "emp_code": code, "name": f"员工{code}", "workshop": "甲", "reason": "易混淆字符",
        }
    for raw, process in (("５０６车", "chemao"), ("5O6称", "chengmao"), ("5O6挑", "chengmao")):
        candidates = suggest_employees(raw, roster)
        assert candidates[0]["emp_code"] == "506"
        assert all(s["process_type"] == process for s in candidates)
    for raw in ("560", "56", "5006"):
        assert "506" in {s["emp_code"] for s in suggest_employees(raw, roster)}
    assert [s["emp_code"] for s in suggest_employees("507", roster, limit=10)] == ["503", "504", "506", "508"]
    name, workshop, flags = match_employee("507", roster)
    assert name == workshop == ""
    suggestions = flags[0].meta["suggestions"]
    assert [s["emp_code"] for s in suggestions] == ["503", "504", "506"]
    assert all(s["reason"] == "1位偏差" for s in suggestions)

    master = MasterDataContext(employees_by_code=roster)
    sheet = RawSheetExtraction(rows=[
        RowExtraction(row_seq=i, section="upper_main", emp_label_raw=label)
        for i, label in enumerate(("5O4车", "507"), 1)
    ])
    result = reconcile_extracted_sheet(sheet, master)
    live = revalidate_sheet_state(EditableSheetInput(records=[
        EditableRecordInput(**rec.model_dump()) for rec in result.records
    ]), master)
    for records in (result.records, live.records):
        invalid, unknown = records
        assert invalid.staff_code == invalid.staff_name == invalid.workshop == ""
        flag = next(f for f in invalid.flags if f.code == "INVALID_EMP_LABEL")
        candidate = flag.meta["suggestions"][0]
        assert flag.severity == "error" and candidate["emp_code"] == "504"
        assert candidate["process_type"] == "chemao"
        assert unknown.staff_code == "507" and unknown.staff_name == unknown.workshop == ""
        flag = next(f for f in unknown.flags if f.code == "UNKNOWN_EMP_ID")
        assert flag.meta["suggestions"] == suggestions


def test_ocr_evidence_survives_manual_save_and_live_revalidation(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "OCR_PROVIDER", "mock")
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path))
    (tmp_path / "0018730.jpg").write_bytes(b"mock")
    payload = mock._build_sample_0018730()
    first = payload["rows"][0]
    first["bbox_norm"] = [100, 200, 900, 260]
    cell = first["daily_cells"][0]
    cell["bbox_norm"] = [200, 210, 240, 250]
    monkeypatch.setattr(mock, "_REAL_SAMPLES", [("0018730", payload)])
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    Session = sessionmaker(engine)
    with Session() as db:
        img = SubmissionImage(original_filename="0018730.jpg", orig_file_path="0018730.jpg",
                              proc_file_path="0018730.jpg", ocr_status="pending")
        sub = Submission(submission_no="TEST-003", work_date=date(2026, 12, 19), images=[img],
                         uploader=User(username="test", display_name="测试", password_hash="unused"))
        db.add(sub)
        db.commit()
        sid, iid = sub.id, img.id

    asyncio.run(run_image_ocr_pipeline(iid, session_factory=Session))
    with Session() as db:
        sub = db.get_one(Submission, sid)
        img = sub.images[0]
        assert img.ocr_status == "completed", img.ocr_raw_json
        rec = sub.records[0]
        original = img.ocr_evidence_json, rec.ocr_evidence_json
        sheet, row = map(json.loads, original)
        assert sheet["document_confidence"] == 0.9 and sheet["bottom_total_altered"]
        assert sheet["red_ink_candidates"][0]["numeric_value"] == 2.12
        assert sheet["price_source"] == row["price_source"] == "red_ink"
        assert Decimal(row["price_arbitration"]["selected"]) == Decimal("2.12")
        assert row["price_arbitration"] == sheet["price_arbitration"]
        assert row["bbox_image_rev"] == img.image_rev == 2
        assert row["bbox_norm"] == first["bbox_norm"]
        assert row["cell_bboxes"] == {str(cell["col_index"]): cell["bbox_norm"]}
        assert row["confidence_breakdown"]["min_day_index"] == 5
        assert row["confidence_breakdown"]["min_day_confidence"] == 0.82
        img.ocr_raw_json = '{"document_confidence":0.1}'
        rec.quantity, rec.quantity_source, rec.is_manually_edited = 207, "manual", True
        db.commit()

        # Draft detail runs revalidate_sheet_state against the edited values.
        detail = serialize_submission_detail(db, sub)
        assert detail.rule_change_notice is None
        assert detail.images[0].ocr_evidence == sheet
        assert detail.records[0].ocr_evidence == row
        assert detail.records[0].quantity_source == "manual" and row["quantity_source"] == "row_total"
        db.add(AppSetting(key="validation.ocr_low_confidence_threshold", value_json="0.9"))
        db.commit()
        assert serialize_submission_detail(db, sub).rule_change_notice
        sub.remark = "再次保存"
        db.commit()
        assert serialize_submission_detail(db, sub).rule_change_notice is None
        db.add(Employee(emp_code="503", name="新姓名"))
        db.commit()
        assert serialize_submission_detail(db, sub).rule_change_notice
        assert (img.ocr_evidence_json, rec.ocr_evidence_json) == original
        sub.status = "approved"
        db.commit()
        db.add(Employee(emp_code="504", name="另一员工"))
        db.commit()
        assert serialize_submission_detail(db, sub).rule_change_notice is None
        sheet["price_arbitration"]["api_key"] = "secret-marker"
        row["confidence_breakdown"]["raw"] = {"api_key": "secret-marker"}
        img.ocr_evidence_json = json.dumps(sheet)
        rec.ocr_evidence_json = json.dumps({
            **row, "bbox_image_rev": True, "bbox_norm": [True, 0, 10, 10],
            "cell_bboxes": {**row["cell_bboxes"], "bad": cell["bbox_norm"], "10": [2, 0, 1, 1]},
        })
        clean = serialize_record(rec).ocr_evidence
        assert "bbox_image_rev" not in clean
        assert "bbox_norm" not in clean and clean["cell_bboxes"] == row["cell_bboxes"]
        assert "secret-marker" not in serialize_submission_detail(db, sub).model_dump_json()
        # 旧记录没有独立证据，只能按工序回放图片级价格候选。
        for record in sub.records:
            record.ocr_evidence_json = None
        replay = serialize_submission_detail(db, sub)
        assert {r.process_type for r in replay.records} == {"main", "chemao", "chengmao"}
        for record in replay.records:
            evidence = record.ocr_evidence
            assert evidence["document_confidence"] == sheet["document_confidence"]
            if record.process_type == "main":
                assert evidence["red_ink_candidates"] == sheet["red_ink_candidates"]
                assert evidence["price_arbitration"]["applicable_candidates"]
            else:
                assert not {"red_ink_candidates", "price_source", "price_arbitration"}.intersection(evidence)
        img.ocr_status = "pending"
        assert img.ocr_evidence_json is None


def test_duplicate_sheet_references_are_scoped_for_live_and_approved_details():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with sessionmaker(engine)() as db:
        owner = User(username="owner", display_name="财务", password_hash="unused")
        other = User(username="other", display_name="其他", password_hash="unused")
        current, own, hidden = [
            Submission(submission_no=no, work_date=date(2026, 12, 19), uploader=user, images=[
                SubmissionImage(original_filename="a.jpg", orig_file_path="a.jpg", proc_file_path="p.jpg",
                                sheet_no="0018999", ocr_status="completed")
            ]) for no, user in [("CURRENT", owner), ("OWN", owner), ("SECRET", other)]
        ]
        db.add_all([current, own, hidden])
        db.commit()
        for status in ("draft", "approved"):
            current.status = status
            admin = serialize_submission_detail(db, current)
            duplicate = next(f for f in admin.images[0].flags if f.code == "DUPLICATE_SHEET_NO")
            refs = {r["submission_no"]: r for r in duplicate.meta["existing_submissions"]}
            assert refs["OWN"] == {"id": own.id, "submission_no": "OWN", "work_date": "2026-12-19",
                                   "status": "draft", "uploader_id": owner.id, "can_view": True}
            assert refs["SECRET"]["id"] == hidden.id
            finance = serialize_submission_detail(db, current, finance_id=owner.id)
            assert "SECRET" not in finance.model_dump_json()
            for flags in (finance.images[0].flags, finance.validation.sheet_issues[str(current.images[0].id)]):
                filtered = next(f for f in flags if f.code == "DUPLICATE_SHEET_NO")
                assert sorted(filtered.meta["existing_submissions"], key=lambda r: r["can_view"]) == [
                    {"can_view": False}, refs["OWN"],
                ]
            # 旧审批快照还会将其他批次号拼进提示语。
            duplicate.message = "重复（OWN、SECRET）"
            duplicate.meta["existing_submissions"] = ["OWN", "SECRET"]
            current.images[0].sheet_flags_json = json.dumps([duplicate.model_dump()])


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
        candidates = by_label[lbl].ocr_evidence["price_arbitration"]["applicable_candidates"]
        assert [c["numeric_value"] for c in candidates] == [0.57]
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
                RedInkCandidate(text_raw="2.25", numeric_value=2.25, zone="header_or_title", confidence=0.98),
                RedInkCandidate(text_raw="18", numeric_value=18, zone="spec_or_other"),
                RedInkCandidate(text_raw="999", numeric_value=999, zone="in_grid"),
                RedInkCandidate(text_raw="0", numeric_value=0, zone="in_grid"),
                RedInkCandidate(text_raw="0.6", numeric_value=0.6, zone="bottom_process"),
            ]
        }
    )
    conflict = reconcile_extracted_sheet(conflict_ext, master_dup)
    assert "DUPLICATE_SHEET_NO" in _flag_codes(conflict.sheet_flags)
    rec0 = conflict.records[0]
    for evidence in (conflict.ocr_evidence, rec0.ocr_evidence):
        valid, spec, abnormal, zero, other = evidence["red_ink_candidates"]
        assert valid["applicable"] is True and valid["exclude_reason"] is None
        assert all(c["applicable"] is False and c["exclude_reason"] for c in (spec, abnormal, zero, other))
        assert spec["exclude_reason"] == "规格区数字已排除"
        assert other["exclude_reason"] == "非当前工序"
        assert evidence["price_arbitration"]["applicable_candidates"] == [valid]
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
