---
goal: Add Per-Category Subtotals to Boss Webpage RecordTable and Exported Excel
version: 1.0
date_created: 2026-12-19
last_updated: 2026-12-19
owner: worklog-ocr
status: 'Completed'
tags: ['feature', 'frontend', 'backend', 'excel', 'workbench']
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

When a submission contains one or more images with multiple products (`品名`), processes (`工序`), specifications (`规格`), or unit prices (`单价`), users need per-category subtotal rows (`每类小计`) displayed directly beneath each category's recognized rows in both the Boss Webpage (`核对工作台` / `复验详情`, powered by `RecordTable.tsx`) and the exported `.xlsx` workbook (`backend/app/services/exporter.py`).

This plan incorporates the user's confirmed decisions:
1. **Grouping dimension (Option A)**: Group by `(品名/工序, 规格, 单价, 单位)` so distinct products, specs, unit prices, or units never merge into a single subtotal.
2. **Row ordering**: Reorder/regroup rows so records belonging to the same category are clustered contiguously together (preserving original row order within each category), with a subtotal row directly underneath each category block.

## 1. Requirements & Constraints

- **REQ-001**: Category key across both frontend (`RecordTable.tsx`) and backend Excel export (`exporter.py`) MUST be `(product_label, spec_detail, normalized_unit_price, unit)` where:
  - `product_label` = `rec.product_spec.strip()` → `PROCESS_DISPLAY_NAMES[rec.process_type]` (`车毛`/`称毛`) → `img.normalized_product.strip()` → `"主加工"`.
  - `spec_detail` = `img.price_field_text_raw.strip()` → `img.product_name_raw.strip()` → `img.normalized_product.strip()` → `""` (empty string when `img` is null).
  - `normalized_unit_price` = price quantized to 4 decimal places (`Decimal("0.0001")` on backend; `Number(price.toFixed(4))` on frontend) or `null` when missing.
  - `unit` = `(rec.unit || "").strip()` (frontend defaults display fallback to `'条'` when empty, while grouping normalizes empty unit to `''` or `'条'` consistently).
- **REQ-002**: Same-category rows MUST be clustered contiguously together (preserving relative order within each category by `(image_sort_order, row_index, id)`), and a subtotal row MUST be rendered directly beneath each category block.
- **REQ-003**: In `RecordTable.tsx` (shared by `AdminReviewPage` and `FinanceWorkbenchPage`):
  - Keep the top-level `process_type` sections (`主加工 · 上表`, `车毛 · 底部`, `称毛 · 底部`).
  - Within each `process_type` section, cluster rows by the REQ-001 category key (preserving first-seen category order).
  - If a `process_type` section has **2 or more** distinct categories: render a distinct per-category subtotal `<tr>` directly beneath each category's rows, showing category label (product + spec if distinct + unit price if present), row count, summed quantity + unit, and summed amount; retain the `process_type` group subtotal `<tr>` below all categories in that section.
  - If a `process_type` section has **only 1** category: avoid duplicate identical subtotal rows by displaying the category label (and unit/price context) directly in the existing group subtotal row.
  - In `mode="edit"` (`FinanceWorkbenchPage`), editing `product_spec` or `unit_price` inline MUST NOT cause the row being edited to jump away mid-typing. Stabilize category grouping order or only regroup when not actively editing a grouping key field (e.g., maintain stable grouping until blur/save or disable live regrouping while a grouping-key input has focus, while still recalculating subtotal numbers live).
  - Preserve `rowRefs`, `inputRefs`, `expandedIds`, `DailyCellsDrawer`, `onlyIssues`, `adminFilter`, and `scope` (`当前图` / `全部`) behaviors.
- **REQ-004**: In `backend/app/services/exporter.py`:
  - **Sheet 1 (`工资明细`)**:
    - Within each submission (or across the export, grouped per submission first so multi-submission exports remain organized by `submission_no`), cluster detail rows by category key `(product_label, spec_detail, norm_price, unit)` in first-seen category order (preserving original `row_index, id` order within each category).
    - Insert a styled **category subtotal row** directly beneath each category block:
      - Column 6 (`品名/工序`): `【小计】{product_label}（{count}条）`
      - Column 7 (`规格`): `{spec_detail}`
      - Column 8 (`数量`): Excel formula `=SUM(H{start}:H{end})`
      - Column 9 (`单位`): `{unit}`
      - Column 10 (`单价`): `norm_price` (if not None)
      - Column 11 (`金额`): Excel formula `=SUM(K{start}:K{end})`
      - Styling: bold font, soft fill (`PatternFill(fill_type="solid", start_color="F1F5F9", end_color="F1F5F9")`), thin top/bottom border.
    - Insert a styled **grand total row** at the bottom of `工资明细` (when there is at least 1 detail row):
      - Column 6 (`品名/工序`): `【总计】（共{total_count}条）`
      - Column 8 (`数量`): `=SUM(H{sub1},H{sub2},...)` (summing only subtotal rows to prevent double-counting, or `None` if mixed units exist—still sum if uniform unit, and always sum amount). Specifically: if all non-empty units are identical (or all empty), write `=SUM(...)` across subtotal rows and fill Column 9 (`单位`); if mixed units, leave Column 8 empty or omit unit so it is not misleading—actually, to stay consistent with Sheet 2/3 and avoid breaking numeric checks, write `=SUM(...)` across subtotal rows for Column 8 and only fill Column 9 when uniform unit.
      - Column 11 (`金额`): `=SUM(K{sub1},K{sub2},...)` across all category subtotal rows.
      - Styling: bold font, accent fill (`E2E8F0`), thin top + double bottom border.
  - **Sheet 2 (`按员工汇总`)** & **Sheet 3 (`按品名与单价汇总`)**:
    - Append a styled **total row** (`【总计】`) at the bottom when data rows exist, using Excel `=SUM(...)` formulas for numeric summary columns (`总数量`, `总金额`, and `单据数` left blank on Sheet 2 since documents overlap across employees).
  - **CSV Export (`build_csv_response`)**:
    - MUST remain pure flat detail rows with no subtotal/total rows, keeping formula-injection escaping (`_safe_excel_text`) intact.
- **SEC-001**: All user/OCR text cells in Excel and CSV exports MUST continue to pass through `_safe_excel_text` to prevent formula injection, while intentional Excel `=SUM(...)` formulas written by the exporter are applied directly to numeric subtotal/total cells only.
- **CON-001**: Numeric precision MUST remain exact: backend uses `Decimal` (`ROUND_HALF_UP` to `0.01` for amounts, `0.0001` for prices; write clean `round(float(val), 4)` / `Decimal` values so openpyxl does not emit IEEE-754 artifacts like `0.07000000000000001`); frontend uses `computePreviewAmount` (`BigInt` `ROUND_HALF_UP`).
- **CON-002**: Existing backend export tests (`backend/tests/test_master_data_and_export.py` and `backend/tests/test_api.py`) assert exact `ws.max_row` and cell coordinates; they MUST be updated to reflect subtotal/total rows and expanded with new category-subtotal test cases.
- **PAT-001**: Reuse existing Tailwind utility tokens in `RecordTable.tsx` and existing `openpyxl` conventions in `exporter.py`; do not introduce new third-party dependencies.

## 2. Implementation Steps

### Implementation Phase 1: Backend Excel Export & Tests

- GOAL-001: Implement per-category clustering, subtotal rows, and grand total rows in `backend/app/services/exporter.py` with full test coverage.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | Refactor `_collect_rows` and add category clustering helper in `backend/app/services/exporter.py` to group records per submission by `(product_label, spec_detail, norm_price, unit)` in first-seen category order while keeping `build_csv_response` flat and unchanged in structure. | ✅ | 2026-12-19 |
| TASK-002 | Update `build_xlsx_response` and `_write_sheet` (or add `_write_detail_sheet_with_subtotals` and `_append_total_row`) in `backend/app/services/exporter.py` to emit styled per-category subtotal rows (`=SUM(H{s}:H{e})`, `=SUM(K{s}:K{e})`) and grand total rows on Sheets 1, 2, and 3, with clean numeric formatting and auto column widths. | ✅ | 2026-12-19 |
| TASK-003 | Update existing assertions in `backend/tests/test_master_data_and_export.py` and `backend/tests/test_api.py`, and add new unit tests covering single-image multi-category, multi-image cross-category, same-product different-price separation, mixed units, and CSV flatness. | ✅ | 2026-12-19 |

### Implementation Phase 2: Boss Webpage & Finance Workbench (`RecordTable.tsx`)

- GOAL-002: Implement per-category clustering and subtotal rows inside `frontend/src/components/workbench/RecordTable.tsx` with edit-mode focus stability.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-004 | Add category key/label resolution helper (`resolveRecordCategory`) in `frontend/src/components/workbench/RecordTable.tsx` matching REQ-001 (`product_label`, `spec_detail` from `imageMap`, `unit_price`, `unit`), and subdivide each `process_type` group into clustered category subgroups preserving first-seen order. | ✅ | 2026-12-19 |
| TASK-005 | Add edit-mode focus stabilization so actively editing `product_spec` or `unit_price` does not jump the focused row to another category mid-keystroke (freeze category membership/order while a grouping-key input is focused, refresh on blur), while live-recalculating subtotal quantities and amounts on every keystroke. | ✅ | 2026-12-19 |
| TASK-006 | Render per-category subtotal `<tr>` rows beneath each category block (when a `process_type` group has ≥2 categories) and enrich single-category group subtotal rows with the category label/unit, keeping `colSpan=11`, sequential `#` numbering, `DailyCellsDrawer`, and all filter modes intact. | ✅ | 2026-12-19 |

### Implementation Phase 3: Verification

- GOAL-003: Verify backend tests and frontend TypeScript/Vite build pass cleanly after all edits.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-007 | Run `pytest backend/tests/test_master_data_and_export.py backend/tests/test_api.py backend/tests/test_admin_review_flow.py` and `ruff check backend/app/services/exporter.py backend/tests/test_master_data_and_export.py backend/tests/test_api.py`. | ✅ | 2026-12-19 |
| TASK-008 | Run `npm run build` (`tsc -b && vite build`) in `frontend/`. | ✅ | 2026-12-19 |

## 3. Alternatives

- **ALT-001**: Group per image (`sheet_no`) first and never merge identical categories across images (Option B). Rejected by user in favor of Option A (`品名/工序 + 规格 + 单价 + 单位`) so identical product/spec/price lines across images aggregate cleanly.
- **ALT-002**: Keep original row order without regrouping and only insert subtotals on contiguous category changes. Rejected by user; regrouping clusters identical categories together cleanly.
- **ALT-003**: Compute static numeric values in Excel subtotal cells instead of `=SUM(...)` formulas. Rejected because Excel `=SUM(...)` formulas allow finance/boss users to inspect and dynamically recalculate totals if they tweak cells in Excel.

## 4. Dependencies

- **DEP-001**: `openpyxl>=3.1.5` (already in `backend/pyproject.toml`) for `.xlsx` formulas, `PatternFill`, `Border`, `Side`, and `Font`.
- **DEP-002**: `computePreviewAmount` (`frontend/src/api/validation.ts`) and `formatNumber` (`frontend/src/utils/format.ts`) for exact frontend arithmetic and display formatting.

## 5. Files

- **FILE-001**: `backend/app/services/exporter.py` — Per-category clustering, subtotal rows, grand total rows, and styling for `.xlsx` export.
- **FILE-002**: `backend/tests/test_master_data_and_export.py` — Updated and new unit tests for `.xlsx` category subtotals and `.csv` export.
- **FILE-003**: `backend/tests/test_api.py` — Updated export row-count assertion for `工资明细`.
- **FILE-004**: `frontend/src/components/workbench/RecordTable.tsx` — Per-category clustering, edit-mode focus stabilization, and subtotal row rendering for both Boss Review (`AdminReviewPage`) and Finance Workbench (`FinanceWorkbenchPage`).

## 6. Testing

- **TEST-001**: Single-image submission containing multiple processes/categories (e.g., `main` + `chemao` + `chengmao`) exports distinct subtotal rows under each category and a matching grand total row in `工资明细`.
- **TEST-002**: Multi-image submission with interleaved records of different products/specs/prices clusters same-category rows together and separates same-product different-price records (e.g. `车毛 @ 0.60` vs `车毛 @ 0.57`) into distinct subtotal blocks.
- **TEST-003**: Mixed units (`条` vs `件`) on same product/price are kept in separate category blocks so quantities of incompatible units are never summed together.
- **TEST-004**: CSV export contains only header + flat detail rows (no subtotal/total rows) with formula-injection escaping intact.
- **TEST-005**: Frontend TypeScript check and Vite production bundle (`npm run build`) succeed with zero errors.

## 7. Risks & Assumptions

- **RISK-001**: In `mode="edit"` on `FinanceWorkbenchPage`, live regrouping when typing in `品名/工序` or `单价` would unmount/move the `<input>` and drop focus. Mitigated by TASK-005 (deferring regrouping while a grouping-key input is focused).
- **RISK-002**: `openpyxl` does not evaluate formulas when saving; Excel computes cached values upon opening. Tests inspecting `.xlsx` cells must verify formula strings (`=SUM(...)`) rather than `data_only=True` cached values.
- **ASSUMPTION-001**: All records within a submission use the live `WorkRecord` columns as the authoritative source of truth (no shadow `corrected_*` columns exist).

## 8. Related Specifications / Further Reading

- `plan/feature-admin-control-and-ux-1.md`
- `docs/superpowers/specs/2026-12-19-admin-control-and-ux-prd.md`
