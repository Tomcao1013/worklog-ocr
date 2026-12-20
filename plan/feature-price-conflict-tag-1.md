---
goal: 单价与工价库不一致改为灰色「与工价库不同」标签，不再变黄、不再要求确认
version: 1.0
date_created: 2026-12-20
last_updated: 2026-12-20
owner: worklog-ocr
status: 'Completed'
tags: [feature, ux, reconcile]
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-green)

工价库维护不及时，单价与工价库不一致 (`PRICE_CONFLICT`) 目前是黄灯警告：行变黄、计入待确认、需要「保留图面」确认。本计划把它降级为提示信息：行状态列显示灰色「与工价库不同」标签，不变黄、不计入待确认、不参与问题导航；展开行时保留「改用 {工价库价}」一键替换；顶部 `PriceLibraryNotice` 汇总条同时统计这类记录。基于已完成的 `plan/feature-price-library-notice-1.md`（`RATE_NOT_IN_MASTER` 已为 info）。

## 1. Requirements & Constraints

- **REQ-001**: 后端 `PRICE_CONFLICT` 的 `severity` 为 `info`；不再使 `triage_status` 变 `yellow`，不计入 `warning_count` / `unresolved_warning_count`，不挡提交。
- **REQ-002**: `RecordTable` 状态列：未解决的 info 级 `PRICE_CONFLICT` 显示 `slate` 色 `Badge`，文案 `与工价库不同`；排序在所有 error、warning 之后、`已改` / `新增` 之前；仍只显示第一项 + `+N`。该标签不改变行背景（`rowBg` 只对 rose/amber 着色，保持不变）。
- **REQ-003**: 展开行的问题列表里，`PRICE_CONFLICT` 显示同一灰色标签与后端 message，并在可编辑时显示 `改用 {formatUnitPrice(suggested_value)}` 按钮（行为与现有一致）；不显示「保留图面」/「确认无误」/「撤销确认」按钮。
- **REQ-004**: `PriceLibraryNotice` 同时统计 `RATE_NOT_IN_MASTER` 与 `PRICE_CONFLICT`（均按 code，不看 severity）。文案：
  - 仅未收录：保持现有文案不变：`工价库未收录 {pairCount} 个品名/工序，涉及 {recordCount} 条记录：{列表}`。
  - 仅不同：`{conflictCount} 条记录单价与工价库不同`。
  - 两者都有：两段以 `；` 连接，未收录在前。
  - 两者都为 0：不渲染。`title` 仍为未收录完整列表（无未收录时不设 `title`）。
- **REQ-005**: `RATE_NOT_IN_MASTER` 的表现保持 `feature-price-library-notice-1` 的结果不变：行内不显示标签，只在顶部汇总。
- **CON-001**: 不新增后端字段、接口、迁移、设置项、开关。不做“确认后隐藏标签”：info 不可确认，标签在单价改为工价库价后由重算自动消失。
- **CON-002**: 不修改 `FLAG_LABELS` 以外的通用逻辑签名；`hasUnresolvedIssue`、`hasFieldWarning`、`collectNavigationIssues`、`recordHasFlagIssue`、`exporter.py` 均已只处理 error/warning，保持不动。
- **CON-003**: 前端无测试框架，前端验证只用 `cd frontend && npm run build`。
- **GUD-001**: 文案遵循 `UI_UX_DESIGN.md` §2.5。

## 2. Implementation Steps

### Implementation Phase 1

- GOAL-001: 后端降级 `PRICE_CONFLICT`。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | `backend/app/services/reconcile/price_arbiter.py` `check_price_against_master()`：`PRICE_CONFLICT` 的 `FlagItem` 改 `severity="info"`；`code`/`field`/`message`/`suggested_value`/`meta` 不变。 | ✅ | 2026-12-20 |
| TASK-002 | `backend/tests/test_reconcile_engine.py` `test_green_sheet_auto_verified_and_duplicate_and_price_conflict`（约 419 行起）：第 2 段 `assert conflict.triage_status == "yellow"` 改为断言 `pc_flags[0].severity == "info"`；黄灯仍由同段的 `DUPLICATE_SHEET_NO`/`DUPLICATE_ENTRY` 决定，按实际结果保留或调整 triage 断言。第 3 段若有依赖 `PRICE_CONFLICT` 计入 warning 或被 `resolved_flags` 清除的断言，按“PRICE_CONFLICT 不计入 warning”更新。不删除断言来绕过。 | ✅ | 2026-12-20 |

### Implementation Phase 2

- GOAL-002: 前端行标签与汇总。可与 Phase 1 并行。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-003 | `frontend/src/components/workbench/RecordTable.tsx`：`FLAG_LABELS.PRICE_CONFLICT` 改为 `'与工价库不同'`。`getRecordStatus()`（约 147-174 行）：新增 `const notes: StatusItem[] = []`；循环中对 `!flag.resolved && flag.severity === 'info' && flag.code === 'PRICE_CONFLICT'` 推入 `notes`（`tone: 'slate'`），不再进入 `details`；`items = [...errors, ...warnings, ...notes]`，后接现有 `已改`/`新增`。 | ✅ | 2026-12-20 |
| TASK-004 | `RecordTable.tsx` `RecordIssues()`（约 177-227 行）：把 `改用 {price}` 按钮从 `flag?.severity === 'warning' && onToggleFlag` 条件块中拆出，使 `price !== null && onApplyPrice` 时独立渲染（info 与 warning 均可）；确认/撤销按钮仍只在 `severity === 'warning' && onToggleFlag` 时渲染。两个按钮继续放在同一个 `flex shrink-0 items-center gap-1` 容器中。 | ✅ | 2026-12-20 |
| TASK-005 | `frontend/src/components/workbench/PriceLibraryNotice.tsx`：在现有 `useMemo` 中增加 `conflictCount`（含 `PRICE_CONFLICT` 的记录数）；按 REQ-004 组装文案与渲染条件。不改组件 props 与挂载位置。 | ✅ | 2026-12-20 |

### Implementation Phase 3

- GOAL-003: 文档与校验。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-006 | `CHANGELOG.md` `## [Unreleased]` → `### 改进与修复` 追加一条：「单价与工价库不一致改为灰色「与工价库不同」标签，不再标黄、不计入待确认，可一键改用工价库单价。」 | ✅ | 2026-12-20 |
| TASK-007 | `docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md`：约 193 行 `PRICE_CONFLICT` 描述由“黄灯”改为 `info`（灰色标签，不触发黄灯）；约 241 行表格中 `🟡 warning \| record \| PRICE_CONFLICT` 行移为 `ℹ️ info \| record \| PRICE_CONFLICT \| 单价与工价库不同（附 suggested_value） \| 行内灰色标签，可一键改用工价库单价`。 | ✅ | 2026-12-20 |
| TASK-008 | 运行 `cd backend && uv run pytest tests/test_reconcile_engine.py tests/test_api.py tests/test_finance_pipeline.py tests/test_master_data_and_export.py`、`cd backend && uv run ruff check`、`cd frontend && npm run build`，全部通过。 | ✅ | 2026-12-20 |

## 3. Alternatives

- **ALT-001**: 删除工价库。否决：会失去主单价缺失时的参考价兜底 (`PRICE_INFERRED_BY_PROCESS`) 和单价读错的唯一线索。
- **ALT-002**: 保持 warning，仅把标签颜色改灰。否决：仍计入待确认、仍挡自动确认，与“不强制确认”矛盾。
- **ALT-003**: 与「工价库未匹配」共用同一标签文案。否决：两种情况含义不同（库里没有 vs 价格不同），共用会误导。

## 4. Dependencies

- **DEP-001**: 依赖 `plan/feature-price-library-notice-1.md` 已完成（`PriceLibraryNotice` 已存在并挂载）。

## 5. Files

- **FILE-001**: `backend/app/services/reconcile/price_arbiter.py`
- **FILE-002**: `backend/tests/test_reconcile_engine.py`
- **FILE-003**: `frontend/src/components/workbench/RecordTable.tsx`
- **FILE-004**: `frontend/src/components/workbench/PriceLibraryNotice.tsx`
- **FILE-005**: `CHANGELOG.md`、`docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md`

## 6. Testing

- **TEST-001**: TASK-002 更新后的后端测试：`PRICE_CONFLICT` 为 info，且不计入 warning。
- **TEST-002**: `npm run build` 通过。
- **TEST-003**: 手动：单价与工价库不同的行显示灰色「与工价库不同」、行不变黄、`ValidationBar` 待确认数不含它；展开后可「改用 X」，点后标签消失；顶部汇总条显示「N 条记录单价与工价库不同」。

## 7. Risks & Assumptions

- **RISK-001**: 单价识别错误（如 2.30 读成 2.80）不再强制人工确认；若开启 `auto_verify_green`，仅有此提示的单据会被自动确认。缓解：灰色标签与顶部汇总仍可见；离谱数值仍由 `SUSPICIOUS_PRICE` 拦截。
- **RISK-002**: `exporter.py` 只导出 error/warning 提醒，`PRICE_CONFLICT` 将不再出现在导出的提醒列中。接受。
- **RISK-003**: 已审批单据读取持久化 flags，历史数据里 `PRICE_CONFLICT` 仍为 warning，只读页面上继续显示琥珀色标签。接受，不迁移。
- **ASSUMPTION-001**: 未审批单据的 flags 在详情读取时由 `evaluate_submission_with_db` 实时重算，改动立即生效。

## 8. Related Specifications / Further Reading

- `plan/feature-price-library-notice-1.md`
- `docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md`
- `UI_UX_DESIGN.md` §2.5
