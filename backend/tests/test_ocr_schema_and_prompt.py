import inspect
from pathlib import Path

from app.services.ocr.base import OCRProvider
from app.services.ocr.prompt_builder import BuiltPrompt, build_extraction_prompt
from app.services.ocr.schema import (
    DailyCellExtraction,
    DateColumnHeader,
    ExtraSpecAnnotation,
    RawSheetExtraction,
    RedInkCandidate,
    RowExtraction,
    SheetHeaderExtraction,
    TextValueField,
    parse_raw_sheet_extraction,
)


def test_prompt_builder_loads_all_skills_and_injects_vocab():
    p1 = build_extraction_prompt(["全绒", "加车好1条鸵鸟毛"], include_schema_hint=False)
    p1_dup = build_extraction_prompt(["全绒", "加车好1条鸵鸟毛", "全绒"], include_schema_hint=False)
    p2 = build_extraction_prompt(["全绒", "加车好1条鸵鸟毛", "针脚加密"], include_schema_hint=True)

    assert isinstance(p1, BuiltPrompt)
    assert "只转录" in p1.system_prompt
    assert "单价" in p1.system_prompt
    assert "大括号" in p1.system_prompt
    assert "image_orientation_deg" in p1.system_prompt
    assert "sub_annotation" in p1.system_prompt
    assert "block_index" in p1.system_prompt
    assert "upper_grand_total" in p1.system_prompt
    assert "bottom_process" in p1.system_prompt
    assert "2.30" in p1.system_prompt
    assert "is_red_ink" in p1.system_prompt
    assert "has_brace" in p1.system_prompt
    assert "linked_row_refs" in p1.system_prompt
    assert "row_total" in p1.system_prompt
    assert "bbox_norm" in p1.system_prompt

    assert "全绒" in p1.user_prompt
    assert "RawSheetExtraction" not in p1.user_prompt
    assert "red_ink_candidates" not in p1.user_prompt

    for key in ("red_ink_candidates", "rows", "daily_cells", "header", "image_orientation_deg"):
        assert key in p2.user_prompt

    assert p1.prompt_version.startswith("skills-v1-")
    assert p1.prompt_version == p1_dup.prompt_version
    assert p1.prompt_version != p2.prompt_version


def test_optional_row_and_cell_boxes_fail_softly():
    valid = [100, 200, 900, 260]
    for box in (valid, (100.2, 199.9, 900, 260), [-1, 0, 500, 500], [500, 100, 400, 200],
                [100, 200, 1200, 300], "bad", [True, 0, 10, 10], [0, 1, 2], [0, 0, 1, float('nan')]):
        row = RowExtraction.model_validate({
            "row_seq": 1, "section": "upper_main", "emp_label_raw": "506", "bbox_norm": box,
            "daily_cells": [{"col_index": 1, "value": 42, "bbox_norm": box}],
        })
        expected = valid if box == valid or isinstance(box, tuple) else None
        assert row.bbox_norm == row.daily_cells[0].bbox_norm == expected
        assert row.daily_cells[0].value == 42


def test_soft_parse_preserves_raw_text_on_bad_number():
    payload = {
        "image_orientation_deg": 0,
        "sheet_no_raw": "No 0018730",
        "header": {
            "upper_grand_total": {"raw_text": "1047?", "value": "1047?", "is_altered": True},
            "date_columns": [{"col_index": 10, "raw_text": "3日", "day_number": "３", "sub_annotation": "补"}],
            "extra_spec_annotations": [{"text_raw": "8-15cm", "is_red_ink": True}],
        },
        "red_ink_candidates": [
            {"text_raw": "2.12", "numeric_value": "2.12", "zone": "header_or_title"},
            {
                "text_raw": "0.57",
                "numeric_value": " ０.５７ ",
                "zone": "bottom_process",
                "has_brace": True,
                "linked_row_refs": ["516车", "526车", "506车"],
            },
            {"text_raw": "8-15cm", "numeric_value": "8-15cm", "zone": "spec_or_other"},
        ],
        "rows": [
            {
                "row_seq": 1,
                "section": "upper_main",
                "block_index": 1,
                "emp_label_raw": "503",
                "daily_cells": [
                    {"col_index": 5, "raw_text": "84->94", "value": " 94 ", "is_altered": True},
                    {"col_index": 6, "raw_text": "??", "value": "??", "is_altered": False},
                    {"col_index": 7, "raw_text": "", "value": "", "is_altered": False},
                    {"col_index": 8, "raw_text": "2.50", "value": "２．５０", "is_red_ink": True},
                ],
                "row_total": {"raw_text": "206", "value": "２０６"},
            }
        ],
    }
    res = parse_raw_sheet_extraction(payload)
    assert isinstance(res, RawSheetExtraction)
    assert isinstance(res.header, SheetHeaderExtraction)
    assert isinstance(res.header.date_columns[0], DateColumnHeader)
    assert res.header.date_columns[0].day_number == 3
    assert isinstance(res.header.extra_spec_annotations[0], ExtraSpecAnnotation)
    assert isinstance(res.header.upper_grand_total, TextValueField)
    assert res.header.upper_grand_total.value is None
    assert res.header.upper_grand_total.parse_error is True
    assert res.header.upper_grand_total.raw_text == "1047?"

    assert isinstance(res.rows[0], RowExtraction)
    assert res.rows[0].row_total.value == 206.0
    assert res.rows[0].row_total.parse_error is False

    cells = res.rows[0].daily_cells
    assert isinstance(cells[0], DailyCellExtraction)
    assert cells[0].value == 94.0
    assert cells[0].parse_error is False
    assert cells[1].value is None
    assert cells[1].parse_error is True
    assert cells[2].value is None
    assert cells[2].parse_error is False
    assert cells[3].value == 2.5
    assert cells[3].is_red_ink is True

    cands = res.red_ink_candidates
    assert isinstance(cands[0], RedInkCandidate)
    assert cands[0].numeric_value == 2.12
    assert cands[1].numeric_value == 0.57
    assert cands[1].has_brace is True
    assert cands[1].linked_row_refs == ["516车", "526车", "506车"]
    assert cands[2].numeric_value is None


def test_schema_json_schema_and_ocr_provider_signature():
    schema = RawSheetExtraction.model_json_schema()
    assert schema["type"] == "object"
    assert "rows" in schema["properties"]
    assert "red_ink_candidates" in schema["properties"]

    sig = inspect.signature(OCRProvider.extract)
    assert "image_path" in sig.parameters
    assert "vocab_terms" in sig.parameters
    assert sig.parameters["image_path"].annotation is Path
    assert sig.parameters["vocab_terms"].default is None
