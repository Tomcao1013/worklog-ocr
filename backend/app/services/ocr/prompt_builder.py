from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

SKILLS_DIR = Path(__file__).parent / "skills"

_COMPACT_SCHEMA_HINT = """## 输出 JSON 结构示例
```json
{
  "image_orientation_deg": 0,
  "form_title": "车间产量记录",
  "sheet_no_raw": "No 0018537",
  "document_confidence": 0.95,
  "header": {
    "product_name_raw": null,
    "price_field_text_raw": "52克/2码 净毛34克 车3道",
    "extra_spec_annotations": [{"text_raw": "8-15cm", "is_red_ink": true, "location_hint": null}],
    "date_columns": [{"col_index": 1, "raw_text": "13日", "day_number": 13, "sub_annotation": null}],
    "upper_grand_total": {"raw_text": "3984", "value": 3984, "is_altered": false, "confidence": 0.95}
  },
  "red_ink_candidates": [
    {"text_raw": "2^30", "numeric_value": 2.30, "zone": "header_or_title", "has_brace": false, "linked_row_refs": [], "location_hint": null, "confidence": 0.9}
  ],
  "rows": [
    {
      "row_seq": 1,
      "section": "upper_main",
      "block_index": 1,
      "emp_label_raw": "506",
      "name_raw": null,
      "daily_cells": [{"col_index": 1, "raw_text": "100", "value": 100, "is_altered": false, "is_red_ink": false, "confidence": 0.95}],
      "row_total": {"raw_text": "100", "value": 100, "is_altered": false, "confidence": 0.95},
      "row_note": null
    }
  ]
}
```"""


@dataclass(frozen=True)
class BuiltPrompt:
    system_prompt: str
    user_prompt: str
    prompt_version: str


def _load_system_prompt() -> str:
    skill_files = sorted(SKILLS_DIR.glob("*.md"))
    sections = [path.read_text(encoding="utf-8").strip() for path in skill_files]
    return "\n\n".join(section for section in sections if section)


def _dedupe_terms(vocab_terms: list[str]) -> list[str]:
    seen: set[str] = set()
    result: list[str] = []
    for term in vocab_terms:
        cleaned = term.strip()
        if cleaned and cleaned not in seen:
            seen.add(cleaned)
            result.append(cleaned)
    return result


def build_extraction_prompt(
    vocab_terms: list[str],
    include_schema_hint: bool = False,
) -> BuiltPrompt:
    system_prompt = _load_system_prompt()
    deduped_terms = _dedupe_terms(vocab_terms)

    user_parts = ["请识别这张车间产量记录单据，并严格按系统规则原样转录为 JSON。"]
    if deduped_terms:
        user_parts.append(
            "## 车间高频词表（仅供参考，仍以图面笔迹为准）\n" + "、".join(deduped_terms)
        )
    if include_schema_hint:
        user_parts.append(_COMPACT_SCHEMA_HINT)

    user_prompt = "\n\n".join(user_parts)
    digest = sha256((system_prompt + "|" + ",".join(deduped_terms)).encode("utf-8")).hexdigest()[:8]
    return BuiltPrompt(
        system_prompt=system_prompt,
        user_prompt=user_prompt,
        prompt_version=f"skills-v1-{digest}",
    )
