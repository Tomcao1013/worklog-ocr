import asyncio

import pytest

from eval.run_eval import evaluate_golden_set


def test_golden_eval_passes_on_mock_provider(tmp_path):
    report = asyncio.run(evaluate_golden_set(provider_name="mock", images_dir=tmp_path))
    assert report["total_sheets"] == 3
    assert report["sheet_no_accuracy"] == 1.0
    assert report["emp_code_precision"] == 1.0
    assert report["emp_code_recall"] == 1.0
    assert report["quantity_exact_rate"] == 1.0
    assert report["price_exact_rate"] == 1.0
    assert report["expected_flag_recall"] == 1.0


def test_golden_eval_vision_api_requires_local_images(tmp_path):
    with pytest.raises(FileNotFoundError):
        asyncio.run(evaluate_golden_set(provider_name="vision_api", images_dir=tmp_path))
