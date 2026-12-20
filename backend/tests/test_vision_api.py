import asyncio
import json

import httpx
import pytest

from app.core.config import settings
from app.services.ocr import (
    BuiltPrompt,
    MockOCRProvider,
    OCRProvider,
    PreprocessResult,
    RawSheetExtraction,
    VisionAPIOCRProvider,
    build_extraction_prompt,
    get_ocr_provider,
    parse_raw_sheet_extraction,
    preprocess_image,
)
from app.services.ocr.vision_api import reset_structured_mode_cache


def _configure_vision(monkeypatch, structured_mode: str = "auto", max_retries: int = 1):
    reset_structured_mode_cache()
    monkeypatch.setattr(settings, "OCR_API_KEY", "sk-test")
    monkeypatch.setattr(settings, "OCR_API_BASE_URL", "https://api.example.com/v1")
    monkeypatch.setattr(settings, "OCR_MODEL", "deepseek-v4.1-flash")
    monkeypatch.setattr(settings, "OCR_STRUCTURED_MODE", structured_mode)
    monkeypatch.setattr(settings, "OCR_MAX_RETRIES", max_retries)


def test_vision_api_falls_back_from_json_schema_to_json_object_and_caches(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="auto")
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls: list[dict] = []

    async def fake_post(self, url, headers=None, **kwargs):
        body = kwargs["json"]
        calls.append(body)
        req = httpx.Request("POST", url)
        if body["response_format"]["type"] == "json_schema":
            return httpx.Response(
                400,
                json={
                    "error": {"message": "response_format json_schema is not supported"},
                    "usage": {"prompt_tokens": 5},
                },
                request=req,
            )
        payload = {
            "sheet_no_raw": "No 0018537",
            "header": {"price_field_text_raw": "52克/2码 净毛34克 车3道"},
            "red_ink_candidates": [{"text_raw": "2.30", "numeric_value": 2.3, "zone": "header_or_title"}],
            "rows": [
                {
                    "row_seq": 1,
                    "section": "upper_main",
                    "emp_label_raw": "506",
                    "row_total": {"raw_text": "189", "value": 189},
                }
            ],
        }
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": json.dumps(payload)}}],
                "usage": {"prompt_tokens": 20, "completion_tokens": 0},
            },
            request=req,
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    extracted, meta = asyncio.run(provider.extract(img, vocab_terms=["全绒"]))

    assert len(calls) == 2
    assert calls[0]["response_format"]["type"] == "json_schema"
    assert calls[0]["response_format"]["json_schema"]["name"] == "raw_sheet_extraction"
    assert calls[0]["response_format"]["json_schema"]["strict"] is True
    assert calls[0]["temperature"] == 0
    assert calls[1]["response_format"]["type"] == "json_object"
    assert "red_ink_candidates" in calls[1]["messages"][1]["content"][0]["text"]
    assert calls[1]["messages"][1]["content"][1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert extracted.sheet_no_raw == "No 0018537"
    assert meta["provider"] == "vision_api"
    assert meta["model"] == "deepseek-v4.1-flash"
    assert meta["structured_mode_used"] == "json_object"
    assert meta["retry_count"] == provider.last_retry_count == 1
    assert meta["usage"] == {"prompt_tokens": 25, "completion_tokens": 0}
    assert meta["prompt_version"].startswith("skills-v1-")
    assert "raw" in meta

    # Second call should use cached fallback and NOT send json_schema again.
    _, cached = asyncio.run(provider.extract(img, vocab_terms=["全绒"]))
    assert cached["retry_count"] == provider.last_retry_count == 0
    assert cached["usage"] == {"prompt_tokens": 20, "completion_tokens": 0}
    assert len(calls) == 3
    assert calls[2]["response_format"]["type"] == "json_object"

    # Resetting cache should try json_schema again.
    reset_structured_mode_cache()
    asyncio.run(provider.extract(img, vocab_terms=["全绒"]))
    assert len(calls) == 5
    assert calls[3]["response_format"]["type"] == "json_schema"
    assert calls[4]["response_format"]["type"] == "json_object"


def test_vision_api_falls_back_on_422_response_format_error(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="auto")
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls: list[dict] = []

    async def fake_post(self, url, headers=None, **kwargs):
        body = kwargs["json"]
        calls.append(body)
        req = httpx.Request("POST", url)
        if body["response_format"]["type"] == "json_schema":
            return httpx.Response(
                422,
                json={"detail": "unsupported response_format parameter"},
                request=req,
            )
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": '{"sheet_no_raw": "No 0018730", "rows": []}'}}]},
            request=req,
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    extracted, meta = asyncio.run(provider.extract(img))
    assert len(calls) == 2
    assert extracted.sheet_no_raw == "No 0018730"
    assert meta["structured_mode_used"] == "json_object"


def test_vision_api_json_repair_retry_and_fenced_json(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="json_object", max_retries=2)
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls: list[dict] = []

    async def fake_post(self, url, headers=None, **kwargs):
        body = kwargs["json"]
        calls.append(body)
        req = httpx.Request("POST", url)
        if len(calls) == 1:
            content = "not valid json {oops"
        else:
            content = '```json\n{"sheet_no_raw": "No 0017305", "rows": []}\n```'
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": content}}]},
            request=req,
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    extracted, meta = asyncio.run(provider.extract(img))
    assert len(calls) == 2
    assert extracted.sheet_no_raw == "No 0017305"
    assert meta["structured_mode_used"] == "json_object"
    assert meta["retry_count"] == provider.last_retry_count == 1
    # Second request should carry a repair instruction after the bad output.
    last_msg = calls[1]["messages"][-1]
    assert last_msg["role"] == "user"
    assert "JSON" in last_msg["content"]


def test_vision_api_json_repair_exhausted_raises(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="json_object", max_retries=1)
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls = 0

    async def fake_post(self, url, headers=None, **kwargs):
        nonlocal calls
        calls += 1
        req = httpx.Request("POST", url)
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "{broken"}}]},
            request=req,
        )

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    with pytest.raises(json.JSONDecodeError):
        asyncio.run(provider.extract(img))
    assert calls == 2  # initial attempt + 1 retry
    assert provider.last_retry_count == 1


@pytest.mark.parametrize(
    ("error_usage", "expected"),
    [
        (None, {"prompt_tokens": 50, "completion_tokens": 10}),
        ({"prompt_tokens": 25, "completion_tokens": 3}, {"prompt_tokens": 75, "completion_tokens": 13}),
    ],
)
def test_http_error_after_repair_keeps_usage(tmp_path, monkeypatch, error_usage, expected):
    _configure_vision(monkeypatch, structured_mode="json_object")
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"test")
    invalid = httpx.Response(
        200,
        json={
            "choices": [{"message": {"content": "{broken"}}],
            "usage": {"prompt_tokens": 50, "completion_tokens": 10},
        },
    )
    error = httpx.Response(500, json={"usage": error_usage}) if error_usage else httpx.Response(500)
    responses = iter((invalid, error))

    async def fake_post(self, url, **kwargs):
        resp = next(responses)
        resp.request = httpx.Request("POST", url)
        return resp

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    provider = VisionAPIOCRProvider()
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(provider.extract(img))
    assert provider.last_usage == expected
    assert provider.last_retry_count == 1


def test_timeout_after_schema_fallback_and_repair_keeps_both_retries(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="auto", max_retries=1)
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"test")
    calls = []

    async def fake_post(self, url, **kwargs):
        calls.append(kwargs["json"]["response_format"]["type"])
        if len(calls) == 1:
            return httpx.Response(
                422,
                request=httpx.Request("POST", url),
                json={"detail": "unsupported json_schema", "usage": {"prompt_tokens": 4}},
            )
        if len(calls) == 2:
            return httpx.Response(
                200,
                request=httpx.Request("POST", url),
                json={
                    "choices": [{"message": {"content": "{broken"}}],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 2},
                },
            )
        raise httpx.ReadTimeout("Timeout")

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    provider = VisionAPIOCRProvider()
    with pytest.raises(httpx.ReadTimeout):
        asyncio.run(provider.extract(img))
    assert calls == ["json_schema", "json_object", "json_object"]
    assert provider.last_usage == {"prompt_tokens": 14, "completion_tokens": 2}
    assert provider.last_retry_count == 2


def test_vision_api_non_schema_400_raises_without_fallback(tmp_path, monkeypatch):
    _configure_vision(monkeypatch, structured_mode="auto")
    img = tmp_path / "sheet.jpg"
    img.write_bytes(b"\xff\xd8\xff\xe0test")

    calls = 0

    async def fake_post(self, url, headers=None, **kwargs):
        nonlocal calls
        calls += 1
        req = httpx.Request("POST", url)
        return httpx.Response(400, json={"error": {"message": "invalid api key"}}, request=req)

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    provider = VisionAPIOCRProvider()
    with pytest.raises(httpx.HTTPStatusError):
        asyncio.run(provider.extract(img))
    assert calls == 1


def test_mock_provider_sample_0018537(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f = tmp_path / "sample_0018537.jpg"
    f.write_bytes(b"a")

    ext, meta = asyncio.run(provider.extract(f, vocab_terms=["全绒"]))
    assert isinstance(ext, RawSheetExtraction)
    assert ext.sheet_no_raw == "No 0018537"
    assert ext.header.price_field_text_raw == "52克/2码 净毛34克 车3道"
    assert len(ext.header.date_columns) == 10
    assert ext.header.date_columns[-1].raw_text == "3日"
    assert ext.header.date_columns[-1].day_number == 3
    assert ext.header.upper_grand_total.value == 3984

    red_by_val = {c.numeric_value: c for c in ext.red_ink_candidates}
    assert red_by_val[2.30].zone == "header_or_title"
    assert red_by_val[0.57].zone == "bottom_process"
    assert red_by_val[0.57].has_brace is True
    assert red_by_val[0.57].linked_row_refs == ["516车", "526车", "506车"]
    assert red_by_val[0.07].zone == "bottom_process"
    assert red_by_val[0.07].linked_row_refs == ["504称"]

    upper = [r for r in ext.rows if r.section == "upper_main"]
    bottom = {r.emp_label_raw: r for r in ext.rows if r.section == "bottom_process"}
    assert len(upper) == 12
    assert {r.block_index for r in upper} == {1, 2}
    assert sum(r.row_total.value for r in upper) == 3984
    for r in upper:
        assert sum(c.value for c in r.daily_cells if not c.is_red_ink) == r.row_total.value
    assert next(r for r in upper if r.emp_label_raw == "506").row_total.value == 189

    assert bottom["516车"].row_total.value == 923
    assert sum(c.value for c in bottom["516车"].daily_cells) == 923
    assert bottom["526车"].row_total.value == 853
    assert sum(c.value for c in bottom["526车"].daily_cells) == 853
    assert bottom["506车"].row_total.value == 2208
    assert sum(c.value for c in bottom["506车"].daily_cells) == 2208
    assert bottom["504称"].row_total.value == 3984
    assert sum(c.value for c in bottom["504称"].daily_cells) == 3980

    assert meta["provider"] == "mock"
    assert meta["prompt_version"].startswith("skills-v1-")
    assert meta["fixture"] == "0018537"


def test_mock_provider_sample_0018730(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f = tmp_path / "img_0018730.jpg"
    f.write_bytes(b"b")

    ext, meta = asyncio.run(provider.extract(f))
    assert ext.sheet_no_raw == "No 0018730"
    assert ext.header.price_field_text_raw == "半绒18克 加车好1条鸵鸟毛"
    assert ext.header.upper_grand_total.value == 1047
    assert ext.header.upper_grand_total.is_altered is True

    red_by_val = {c.numeric_value: c for c in ext.red_ink_candidates}
    assert red_by_val[2.12].zone == "header_or_title"
    assert red_by_val[0.60].has_brace is True
    assert red_by_val[0.60].linked_row_refs == ["516车", "526车"]
    assert red_by_val[0.07].linked_row_refs == ["504称"]

    upper = [r for r in ext.rows if r.section == "upper_main"]
    assert [r.emp_label_raw for r in upper] == ["503", "504", "505", "516", "524", "526", "545"]
    assert sum(r.row_total.value for r in upper) == 1047
    for r in upper:
        assert sum(c.value for c in r.daily_cells) == r.row_total.value

    row_503 = upper[0]
    col_5 = next(c for c in row_503.daily_cells if c.col_index == 5)
    assert col_5.raw_text == "84->94"
    assert col_5.value == 94
    assert col_5.is_altered is True

    bottom = {r.emp_label_raw: r for r in ext.rows if r.section == "bottom_process"}
    assert bottom["516车"].row_total.value == 525
    assert bottom["526车"].row_total.value == 523
    assert bottom["504称"].row_total.value == 1047
    assert meta["fixture"] == "0018730"


def test_mock_provider_sample_0017305(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f = tmp_path / "doc_0017305.jpg"
    f.write_bytes(b"c")

    ext, meta = asyncio.run(provider.extract(f))
    assert ext.sheet_no_raw == "No 0017305"
    assert ext.header.product_name_raw == "55-60支"
    assert ext.header.price_field_text_raw == "鸵鸟毛贴边胶带 1米/条"
    assert ext.header.upper_grand_total is None
    assert any(a.text_raw == "8-15cm" and a.is_red_ink for a in ext.header.extra_spec_annotations)

    red_by_text = {c.text_raw: c for c in ext.red_ink_candidates}
    assert red_by_text["2.50"].zone == "in_grid"
    assert red_by_text["2.50"].numeric_value == 2.5
    assert red_by_text["8-15cm"].zone == "spec_or_other"

    assert len(ext.rows) == 12
    assert [r.emp_label_raw for r in ext.rows] == [
        "71", "72", "73", "74", "75", "76", "77", "78", "79", "80", "154", "155"
    ]
    assert all(r.row_total is None for r in ext.rows)

    row_71 = ext.rows[0]
    red_cell = next(c for c in row_71.daily_cells if c.col_index == 3)
    assert red_cell.raw_text == "2.50"
    assert red_cell.value == 2.5
    assert red_cell.is_red_ink is True

    valid_sum = sum(c.value for r in ext.rows for c in r.daily_cells if not c.is_red_ink and c.value is not None)
    assert valid_sum == 667
    assert meta["fixture"] == "0017305"


def test_mock_provider_green_fixture(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f = tmp_path / "clean_green_sheet.jpg"
    f.write_bytes(b"g")

    ext, meta = asyncio.run(provider.extract(f))
    assert ext.sheet_no_raw == "No 0018999"
    assert ext.header.price_field_text_raw == "52克/2码 净毛34克 车3道"
    days = [c.day_number for c in ext.header.date_columns]
    assert days == sorted(days)
    assert ext.header.upper_grand_total.value == 300
    assert not ext.header.upper_grand_total.is_altered

    upper = [r for r in ext.rows if r.section == "upper_main"]
    bottom = {r.emp_label_raw: r for r in ext.rows if r.section == "bottom_process"}
    assert [(r.emp_label_raw, r.row_total.value) for r in upper] == [("506", 100), ("514", 200)]
    assert bottom["516车"].row_total.value == 300
    assert bottom["504称"].row_total.value == 300

    for r in ext.rows:
        assert not r.row_total.is_altered
        assert r.row_total.confidence >= 0.95
        assert sum(c.value for c in r.daily_cells) == r.row_total.value
        assert all(not c.is_altered and not c.is_red_ink and c.confidence >= 0.95 for c in r.daily_cells)
    assert meta["fixture"] == "green"


def test_mock_provider_hash_fallback_and_ocr_exports(tmp_path):
    provider = MockOCRProvider(delay_seconds=0)
    f = tmp_path / "unknown_scan.jpg"
    f.write_bytes(b"deterministic-bytes")
    ext1, meta1 = asyncio.run(provider.extract(f))
    ext2, meta2 = asyncio.run(provider.extract(f))
    assert meta1["fixture"] in {"0018537", "0018730", "0017305"}
    assert meta1["fixture"] == meta2["fixture"]
    assert ext1.sheet_no_raw == ext2.sheet_no_raw

    # Ensure package exports are wired properly.
    assert issubclass(MockOCRProvider, OCRProvider)
    assert issubclass(VisionAPIOCRProvider, OCRProvider)
    assert callable(get_ocr_provider)
    assert callable(parse_raw_sheet_extraction)
    assert callable(preprocess_image)
    assert callable(build_extraction_prompt)
    assert BuiltPrompt is not None
    assert PreprocessResult is not None
