import asyncio
import hashlib
from copy import deepcopy
from pathlib import Path

from app.services.ocr.base import OCRProvider
from app.services.ocr.prompt_builder import build_extraction_prompt
from app.services.ocr.schema import RawSheetExtraction, parse_raw_sheet_extraction


def _cell(
    col_index: int,
    value: float,
    *,
    raw_text: str | None = None,
    is_altered: bool = False,
    is_red_ink: bool = False,
    confidence: float = 0.96,
) -> dict:
    return {
        "col_index": col_index,
        "raw_text": raw_text if raw_text is not None else str(value),
        "value": value,
        "is_altered": is_altered,
        "is_red_ink": is_red_ink,
        "confidence": confidence,
    }


def _total(
    value: float,
    *,
    raw_text: str | None = None,
    is_altered: bool = False,
    confidence: float = 0.96,
) -> dict:
    return {
        "raw_text": raw_text if raw_text is not None else str(value),
        "value": value,
        "is_altered": is_altered,
        "confidence": confidence,
    }


def _build_sample_0018537() -> dict:
    """Block split + brace 0.57 + 504称 mismatch + trailing '3日'."""
    date_columns = [
        {"col_index": i, "raw_text": f"{13 + i}日", "day_number": 13 + i, "sub_annotation": None}
        for i in range(1, 10)
    ] + [{"col_index": 10, "raw_text": "3日", "day_number": 3, "sub_annotation": None}]

    rows = [
        # Block 1: 189+210+312+320+410+350 = 1791
        {"row_seq": 1, "section": "upper_main", "block_index": 1, "emp_label_raw": "506", "daily_cells": [_cell(1, 100), _cell(2, 89)], "row_total": _total(189)},
        {"row_seq": 2, "section": "upper_main", "block_index": 1, "emp_label_raw": "514", "daily_cells": [_cell(1, 110), _cell(3, 100)], "row_total": _total(210)},
        {"row_seq": 3, "section": "upper_main", "block_index": 1, "emp_label_raw": "504", "daily_cells": [_cell(2, 150), _cell(4, 162)], "row_total": _total(312)},
        {"row_seq": 4, "section": "upper_main", "block_index": 1, "emp_label_raw": "505", "daily_cells": [_cell(3, 160), _cell(5, 160)], "row_total": _total(320)},
        {"row_seq": 5, "section": "upper_main", "block_index": 1, "emp_label_raw": "542", "daily_cells": [_cell(4, 200), _cell(6, 210)], "row_total": _total(410)},
        {"row_seq": 6, "section": "upper_main", "block_index": 1, "emp_label_raw": "401", "daily_cells": [_cell(5, 170), _cell(7, 180)], "row_total": _total(350)},
        # Block 2: 340+380+390+405+338+340 = 2193 (Total = 3984)
        {"row_seq": 7, "section": "upper_main", "block_index": 2, "emp_label_raw": "503", "daily_cells": [_cell(2, 170), _cell(6, 170)], "row_total": _total(340)},
        {"row_seq": 8, "section": "upper_main", "block_index": 2, "emp_label_raw": "516", "daily_cells": [_cell(3, 190), _cell(7, 190)], "row_total": _total(380)},
        {"row_seq": 9, "section": "upper_main", "block_index": 2, "emp_label_raw": "524", "daily_cells": [_cell(4, 195), _cell(8, 195)], "row_total": _total(390)},
        {"row_seq": 10, "section": "upper_main", "block_index": 2, "emp_label_raw": "526", "daily_cells": [_cell(5, 200), _cell(9, 205)], "row_total": _total(405)},
        {"row_seq": 11, "section": "upper_main", "block_index": 2, "emp_label_raw": "400", "daily_cells": [_cell(6, 168), _cell(10, 170)], "row_total": _total(338)},
        {"row_seq": 12, "section": "upper_main", "block_index": 2, "emp_label_raw": "545", "daily_cells": [_cell(7, 170), _cell(10, 170)], "row_total": _total(340)},
        # Bottom process: chemao 923+853+2208 = 3984; chengmao 504称 daily sum 3980 != row_total 3984
        {"row_seq": 13, "section": "bottom_process", "block_index": 1, "emp_label_raw": "516车", "daily_cells": [_cell(1, 423), _cell(5, 500)], "row_total": _total(923)},
        {"row_seq": 14, "section": "bottom_process", "block_index": 1, "emp_label_raw": "526车", "daily_cells": [_cell(2, 453), _cell(6, 400)], "row_total": _total(853)},
        {"row_seq": 15, "section": "bottom_process", "block_index": 1, "emp_label_raw": "506车", "daily_cells": [_cell(3, 1108), _cell(8, 1100)], "row_total": _total(2208)},
        {"row_seq": 16, "section": "bottom_process", "block_index": 1, "emp_label_raw": "504称", "daily_cells": [_cell(4, 1980), _cell(9, 2000)], "row_total": _total(3984)},
    ]

    return {
        "image_orientation_deg": 0,
        "form_title": "车间产量记录",
        "sheet_no_raw": "No 0018537",
        "document_confidence": 0.94,
        "header": {
            "product_name_raw": None,
            "price_field_text_raw": "52克/2码 净毛34克 车3道",
            "extra_spec_annotations": [],
            "date_columns": date_columns,
            "upper_grand_total": _total(3984),
        },
        "red_ink_candidates": [
            {
                "text_raw": "2^30",
                "numeric_value": 2.30,
                "zone": "header_or_title",
                "has_brace": False,
                "linked_row_refs": [],
                "location_hint": "表头标题旁",
                "confidence": 0.92,
            },
            {
                "text_raw": "0.57",
                "numeric_value": 0.57,
                "zone": "bottom_process",
                "has_brace": True,
                "linked_row_refs": ["516车", "526车", "506车"],
                "location_hint": "底部车毛大括号",
                "confidence": 0.95,
            },
            {
                "text_raw": "0.07",
                "numeric_value": 0.07,
                "zone": "bottom_process",
                "has_brace": False,
                "linked_row_refs": ["504称"],
                "location_hint": "底部称毛行",
                "confidence": 0.95,
            },
        ],
        "rows": rows,
    }


def _build_sample_0018730() -> dict:
    """Altered handwriting 84->94 + cross-process diff 1047 vs 1048 vs 1047."""
    date_columns = [
        {"col_index": i, "raw_text": f"{9 + i}日", "day_number": 9 + i, "sub_annotation": None}
        for i in range(1, 8)
    ]

    rows = [
        # Upper main sum = 206+150+140+160+135+130+126 = 1047
        {
            "row_seq": 1,
            "section": "upper_main",
            "block_index": 1,
            "emp_label_raw": "503",
            "daily_cells": [
                _cell(1, 112),
                _cell(5, 94, raw_text="84->94", is_altered=True, confidence=0.82),
            ],
            "row_total": _total(206),
        },
        {"row_seq": 2, "section": "upper_main", "block_index": 1, "emp_label_raw": "504", "daily_cells": [_cell(2, 70), _cell(4, 80)], "row_total": _total(150)},
        {"row_seq": 3, "section": "upper_main", "block_index": 1, "emp_label_raw": "505", "daily_cells": [_cell(1, 65), _cell(3, 75)], "row_total": _total(140)},
        {"row_seq": 4, "section": "upper_main", "block_index": 1, "emp_label_raw": "516", "daily_cells": [_cell(2, 80), _cell(6, 80)], "row_total": _total(160)},
        {"row_seq": 5, "section": "upper_main", "block_index": 1, "emp_label_raw": "524", "daily_cells": [_cell(3, 65), _cell(5, 70)], "row_total": _total(135)},
        {"row_seq": 6, "section": "upper_main", "block_index": 1, "emp_label_raw": "526", "daily_cells": [_cell(4, 60), _cell(7, 70)], "row_total": _total(130)},
        {"row_seq": 7, "section": "upper_main", "block_index": 1, "emp_label_raw": "545", "daily_cells": [_cell(6, 60), _cell(7, 66)], "row_total": _total(126)},
        # Bottom process: chemao 525+523 = 1048 vs chengmao 1047 vs main 1047
        {"row_seq": 8, "section": "bottom_process", "block_index": 1, "emp_label_raw": "516车", "daily_cells": [_cell(2, 225), _cell(6, 300)], "row_total": _total(525)},
        {"row_seq": 9, "section": "bottom_process", "block_index": 1, "emp_label_raw": "526车", "daily_cells": [_cell(3, 223), _cell(7, 300)], "row_total": _total(523)},
        {"row_seq": 10, "section": "bottom_process", "block_index": 1, "emp_label_raw": "504称", "daily_cells": [_cell(4, 547), _cell(7, 500)], "row_total": _total(1047)},
    ]

    return {
        "image_orientation_deg": 0,
        "form_title": "车间产量记录",
        "sheet_no_raw": "No 0018730",
        "document_confidence": 0.90,
        "header": {
            "product_name_raw": None,
            "price_field_text_raw": "半绒18克 加车好1条鸵鸟毛",
            "extra_spec_annotations": [],
            "date_columns": date_columns,
            "upper_grand_total": _total(1047, raw_text="1048->1047", is_altered=True, confidence=0.88),
        },
        "red_ink_candidates": [
            {
                "text_raw": "2.12",
                "numeric_value": 2.12,
                "zone": "header_or_title",
                "has_brace": False,
                "linked_row_refs": [],
                "location_hint": "表头标题旁",
                "confidence": 0.94,
            },
            {
                "text_raw": "0.60",
                "numeric_value": 0.60,
                "zone": "bottom_process",
                "has_brace": True,
                "linked_row_refs": ["516车", "526车"],
                "location_hint": "底部车毛大括号",
                "confidence": 0.95,
            },
            {
                "text_raw": "0.07",
                "numeric_value": 0.07,
                "zone": "bottom_process",
                "has_brace": False,
                "linked_row_refs": ["504称"],
                "location_hint": "底部称毛行",
                "confidence": 0.95,
            },
        ],
        "rows": rows,
    }


def _build_sample_0017305() -> dict:
    """In-grid red price 2.50 + empty row totals (sum=667) + unknown emp codes."""
    date_columns = [
        {"col_index": i, "raw_text": f"{i}日", "day_number": i, "sub_annotation": None}
        for i in range(1, 6)
    ]

    # Non-red daily cells sum: 5*55 + 7*56 = 275 + 392 = 667
    specs = [
        ("71", [(1, 30), (2, 26)]),
        ("72", [(1, 28), (2, 27)]),
        ("73", [(1, 30), (2, 25)]),
        ("74", [(1, 30), (2, 26)]),
        ("75", [(1, 28), (2, 28)]),
        ("76", [(1, 25), (2, 30)]),
        ("77", [(1, 30), (2, 25)]),
        ("78", [(1, 27), (2, 28)]),
        ("79", [(1, 28), (2, 28)]),
        ("80", [(1, 26), (2, 30)]),
        ("154", [(1, 28), (2, 28)]),
        ("155", [(1, 28), (2, 28)]),
    ]
    rows: list[dict] = []
    for seq, (code, cells) in enumerate(specs, start=1):
        daily = [_cell(col, val) for col, val in cells]
        if code == "71":
            daily.append(_cell(3, 2.50, raw_text="2.50", is_red_ink=True, confidence=0.94))
        rows.append(
            {
                "row_seq": seq,
                "section": "upper_main",
                "block_index": 1,
                "emp_label_raw": code,
                "daily_cells": daily,
                "row_total": None,
            }
        )

    return {
        "image_orientation_deg": 0,
        "form_title": "车间产量记录",
        "sheet_no_raw": "No 0017305",
        "document_confidence": 0.91,
        "header": {
            "product_name_raw": "55-60支",
            "price_field_text_raw": "鸵鸟毛贴边胶带 1米/条",
            "extra_spec_annotations": [
                {"text_raw": "8-15cm", "is_red_ink": True, "location_hint": "品名下方"}
            ],
            "date_columns": date_columns,
            "upper_grand_total": None,
        },
        "red_ink_candidates": [
            {
                "text_raw": "2.50",
                "numeric_value": 2.50,
                "zone": "in_grid",
                "has_brace": False,
                "linked_row_refs": [],
                "location_hint": "第1行第3列格内",
                "confidence": 0.94,
            },
            {
                "text_raw": "8-15cm",
                "numeric_value": None,
                "zone": "spec_or_other",
                "has_brace": False,
                "linked_row_refs": [],
                "location_hint": "品名下方",
                "confidence": 0.95,
            },
        ],
        "rows": rows,
    }


def _build_green_fixture() -> dict:
    """Clean green-light fixture for Option A auto-verification."""
    date_columns = [
        {"col_index": i, "raw_text": f"{9 + i}日", "day_number": 9 + i, "sub_annotation": None}
        for i in range(1, 4)
    ]

    return {
        "image_orientation_deg": 0,
        "form_title": "车间产量记录",
        "sheet_no_raw": "No 0018999",
        "document_confidence": 0.98,
        "header": {
            "product_name_raw": None,
            "price_field_text_raw": "52克/2码 净毛34克 车3道",
            "extra_spec_annotations": [],
            "date_columns": date_columns,
            "upper_grand_total": _total(300, confidence=0.98),
        },
        "red_ink_candidates": [
            {
                "text_raw": "2.30",
                "numeric_value": 2.30,
                "zone": "header_or_title",
                "has_brace": False,
                "linked_row_refs": [],
                "location_hint": "表头标题旁",
                "confidence": 0.98,
            },
            {
                "text_raw": "0.57",
                "numeric_value": 0.57,
                "zone": "bottom_process",
                "has_brace": True,
                "linked_row_refs": ["516车"],
                "location_hint": "底部车毛大括号",
                "confidence": 0.98,
            },
            {
                "text_raw": "0.07",
                "numeric_value": 0.07,
                "zone": "bottom_process",
                "has_brace": False,
                "linked_row_refs": ["504称"],
                "location_hint": "底部称毛行",
                "confidence": 0.98,
            },
        ],
        "rows": [
            {
                "row_seq": 1,
                "section": "upper_main",
                "block_index": 1,
                "emp_label_raw": "506",
                "daily_cells": [_cell(1, 60, confidence=0.98), _cell(2, 40, confidence=0.98)],
                "row_total": _total(100, confidence=0.98),
            },
            {
                "row_seq": 2,
                "section": "upper_main",
                "block_index": 1,
                "emp_label_raw": "514",
                "daily_cells": [_cell(1, 120, confidence=0.98), _cell(2, 80, confidence=0.98)],
                "row_total": _total(200, confidence=0.98),
            },
            {
                "row_seq": 3,
                "section": "bottom_process",
                "block_index": 1,
                "emp_label_raw": "516车",
                "daily_cells": [_cell(1, 150, confidence=0.98), _cell(2, 150, confidence=0.98)],
                "row_total": _total(300, confidence=0.98),
            },
            {
                "row_seq": 4,
                "section": "bottom_process",
                "block_index": 1,
                "emp_label_raw": "504称",
                "daily_cells": [_cell(1, 150, confidence=0.98), _cell(2, 150, confidence=0.98)],
                "row_total": _total(300, confidence=0.98),
            },
        ],
    }


_REAL_SAMPLES: list[tuple[str, dict]] = [
    ("0018537", _build_sample_0018537()),
    ("0018730", _build_sample_0018730()),
    ("0017305", _build_sample_0017305()),
]
_GREEN_FIXTURE: tuple[str, dict] = ("green", _build_green_fixture())


def _select_fixture(image_path: Path, data: bytes) -> tuple[str, dict]:
    name_lower = image_path.name.lower()
    if "green" in name_lower:
        return _GREEN_FIXTURE
    for key, payload in _REAL_SAMPLES:
        if key in name_lower:
            return key, payload
    idx = hashlib.sha256(data).digest()[0] % len(_REAL_SAMPLES)
    return _REAL_SAMPLES[idx]


class MockOCRProvider(OCRProvider):
    name = "mock"

    def __init__(self, delay_seconds: float = 0.0) -> None:
        self.delay_seconds = delay_seconds

    async def extract(
        self, image_path: Path, vocab_terms: list[str] | None = None
    ) -> tuple[RawSheetExtraction, dict]:
        if self.delay_seconds > 0:
            await asyncio.sleep(self.delay_seconds)

        data = image_path.read_bytes()
        fixture_key, payload = _select_fixture(image_path, data)
        extracted = parse_raw_sheet_extraction(deepcopy(payload))
        prompt_version = build_extraction_prompt(
            vocab_terms or [], include_schema_hint=False
        ).prompt_version
        meta = {
            "provider": self.name,
            "prompt_version": prompt_version,
            "fixture": fixture_key,
            "raw": extracted.model_dump(),
        }
        return extracted, meta
