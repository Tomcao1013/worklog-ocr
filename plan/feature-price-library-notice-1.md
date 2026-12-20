---
goal: 工价库未匹配改为页面顶部汇总提示，不再逐行打标签
version: 1.0
date_created: 2026-12-20
last_updated: 2026-12-20
owner: worklog-ocr
status: 'Completed'
tags: [feature, ux, reconcile]
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-green)

工价稳定，工价库常常没有及时补录，导致大量记录被打上「工价库未匹配」(`RATE_NOT_IN_MASTER`) 行级标签、整张单据变黄、计入「待确认」。本计划把该代码降级为提示信息（不再参与行标签、分诊、待确认计数和问题导航），并在复核工作台右侧顶部用一条醒目的汇总提示统一展示。`PRICE_CONFLICT`（工价库有标准价但与图面不一致）保持现状。

## 1. Requirements & Constraints

- **REQ-001**: `RATE_NOT_IN_MASTER` 不再在 `RecordTable` 的「状态」列显示徽标，不再使行背景或单价单元格变黄，不再进入「仅看异常」、`Alt+↑/↓` 问题导航、`ValidationBar` 的待确认计数、提交前「N 处提醒未确认」弹窗。
- **REQ-002**: `RATE_NOT_IN_MASTER` 不再让单据分诊 (`triage_status`) 变为 `yellow`，不再计入 `validation.warning_count` / `unresolved_warning_count`。
- **REQ-003**: 财务工作台 (`FinanceWorkbenchPage`) 与管理员复核页 (`AdminReviewPage`) 右侧面板中，`ValidationBar` 正下方显示一条琥珀色汇总提示；仅当本单存在 `RATE_NOT_IN_MASTER` 时出现，数量为 0 时不渲染。
- **REQ-004**: 汇总提示文案（固定）：`工价库未收录 {pairCount} 个品名/工序，涉及 {recordCount} 条记录：` + 逐项 `{品名} / {工序中文}`，以 `、` 连接；最多列出 5 项，超出追加 ` 等`；完整列表放在该行 `title` 属性中。品名取 `flag.meta.product_key`，为空时用 `未归一品名`；工序中文映射 `main→主加工`、`chemao→车毛`、`chengmao→称毛`。
- **REQ-005**: `PRICE_CONFLICT`、`PRICE_INFERRED_BY_PROCESS`、`SUSPICIOUS_PRICE`、`MULTIPLE_MAIN_PRICES` 的行为与展示完全不变。
- **CON-001**: 不新增后端字段、接口、数据库列或迁移；汇总在前端由 `detail.validation.record_issues` 计算。
- **CON-002**: 不新增设置项、开关、可关闭/记忆状态、跳转或筛选按钮。
- **CON-003**: 前端没有测试框架，前端验证只用 `cd frontend && npm run build`；不得引入测试依赖。
- **GUD-001**: 文案遵循 `UI_UX_DESIGN.md` §2.5：直接说明结果，不提引擎或比对机制。
- **PAT-001**: 提示条样式复用 `AdminReviewPage.tsx` 现有问题条（约 868-905 行）：`flex shrink-0 items-center gap-2 border-b border-amber-200/80 bg-amber-50/70 px-3.5 py-1.5 text-xs text-amber-900`，图标 `AlertTriangle`（`lucide-react`，`h-4 w-4 shrink-0`）。

## 2. Implementation Steps

### Implementation Phase 1

- GOAL-001: 后端把 `RATE_NOT_IN_MASTER` 降级为 `info`。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | `backend/app/services/reconcile/price_arbiter.py` `check_price_against_master()`：`RATE_NOT_IN_MASTER` 的 `FlagItem` 改为 `severity="info"`；`code`/`field`/`message`/`meta` 不变。不改其他代码。`engine._compute_triage_status` 与 `validation.evaluate_submission_with_db` 只统计 `error`/`warning`，因此无需改动。 | ✅ | 2026-12-20 |
| TASK-002 | `backend/tests/test_reconcile_engine.py` 新增一个测试：使用空 `piece_rates` 的 master，构造单价有效、其他全部合法的单条记录，调用 `revalidate_sheet_state`；断言该记录 flags 中有 `code=="RATE_NOT_IN_MASTER"` 且 `severity=="info"`，且 `triage_status=="green"`、`warning_count==0`。沿用该文件现有 fixture/构造方式。 | ✅ | 2026-12-20 |

### Implementation Phase 2

- GOAL-002: 前端在 `ValidationBar` 下方显示汇总提示。可与 Phase 1 并行。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-003 | 新建 `frontend/src/components/workbench/PriceLibraryNotice.tsx`，默认导出 `PriceLibraryNotice({ recordIssues }: { recordIssues: Record<string, FlagItem[]> \| undefined })`。用 `useMemo` 遍历 `recordIssues`：记录 id 下任一 flag `code === 'RATE_NOT_IN_MASTER'`（不判断 severity，兼容已审批单据的历史持久化数据）即计入 `recordCount`；以 `${product_key}\|${process_type}` 去重得到 `pairCount` 与有序列表。按 REQ-004 渲染，按 PAT-001 加样式；`recordCount === 0` 返回 `null`。工序中文映射在本文件内写一个 3 项常量。 | ✅ | 2026-12-20 |
| TASK-004 | `frontend/src/pages/finance/FinanceWorkbenchPage.tsx`：在右侧面板 `<ValidationBar …/>`（约 1929-1951 行）之后、`SheetHeaderCard` 之前插入 `<PriceLibraryNotice recordIssues={detail.validation?.record_issues} />`（变量名以该处实际可用的 submission detail 为准）。 | ✅ | 2026-12-20 |
| TASK-005 | `frontend/src/pages/admin/AdminReviewPage.tsx`：在 `<ValidationBar readOnly …/>`（约 854-867 行）之后、现有「待处理 N 处」问题条（约 868 行）之前插入同一组件，传入同一 `record_issues`。 | ✅ | 2026-12-20 |
| TASK-006 | `frontend/src/components/workbench/RecordTable.tsx`：从 `FLAG_LABELS` 保留 `RATE_NOT_IN_MASTER: '工价库未匹配'`（展开行详情中 info 项仍以蓝色明细显示，属预期）。确认 `getRecordStatus`/`hasUnresolvedIssue`/`hasFieldWarning` 已只对 `error`/`warning` 生效，无需改动；如有其他处按 code 单独渲染该标签则删除。 | ✅ | 2026-12-20 |

### Implementation Phase 3

- GOAL-003: 文档与校验。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-007 | `CHANGELOG.md` 顶部新增 `## [Unreleased]`，`### 改进与修复` 下一条用户可读说明：「工价库未收录的品名/工序不再逐行标记、不再计入待确认，改为在复核区顶部汇总提示。」 | ✅ | 2026-12-20 |
| TASK-008 | `docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md` 约 192-194、241-242 行：把 `RATE_NOT_IN_MASTER` 从 🟡 warning/record 改为 info，说明由复核区顶部汇总提示展示；`PRICE_INFERRED_BY_PROCESS` 保持原行。 | ✅ | 2026-12-20 |
| TASK-009 | 运行：`cd backend && uv run pytest tests/test_reconcile_engine.py tests/test_api.py tests/test_finance_pipeline.py`、`cd backend && uv run ruff check`、`cd frontend && npm run build`。全部通过。若有既有断言依赖 `RATE_NOT_IN_MASTER` 为 warning、或依赖由它造成的 yellow/warning_count，按新行为更新断言。 | ✅ | 2026-12-20 |

## 3. Alternatives

- **ALT-001**: 仅前端隐藏行标签、保留后端 warning。否决：`ValidationBar` 仍显示「N 待确认」、提交弹窗仍提示未确认，但表格里找不到对应行，更困惑。
- **ALT-002**: 新增后端 `price_library_missing_count` 字段。否决：`record_issues` 已含全部所需数据，新增字段只是冗余。
- **ALT-003**: 加设置开关控制是否逐行标记。否决：增加配置面，需求是单一明确行为。
- **ALT-004**: 提示条加「仅看这些行」筛选/跳转。否决：超出需求，按需再加。

## 4. Dependencies

- **DEP-001**: `lucide-react` 的 `AlertTriangle`（已在项目中使用）。

## 5. Files

- **FILE-001**: `backend/app/services/reconcile/price_arbiter.py` — severity 改为 info。
- **FILE-002**: `backend/tests/test_reconcile_engine.py` — 新增一个测试。
- **FILE-003**: `frontend/src/components/workbench/PriceLibraryNotice.tsx` — 新组件。
- **FILE-004**: `frontend/src/pages/finance/FinanceWorkbenchPage.tsx` — 挂载组件。
- **FILE-005**: `frontend/src/pages/admin/AdminReviewPage.tsx` — 挂载组件。
- **FILE-006**: `CHANGELOG.md`、`docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md` — 文档。

## 6. Testing

- **TEST-001**: TASK-002 的后端测试：只缺工价库的单据为 green，flag 为 info。
- **TEST-002**: `npm run build` 通过（类型检查 + 构建）。
- **TEST-003**: 手动：打开含未收录品名的单据，行状态列无「工价库未匹配」、行不变黄；`ValidationBar` 下出现汇总条且数量正确；无此情况的单据不出现汇总条；含 `PRICE_CONFLICT` 的行仍显示「单价冲突」。

## 7. Risks & Assumptions

- **RISK-001**: 仅因工价库缺失而变黄的单据，降级后变 green；若 `auto_verify_green` 开启，这类单据在识别入库时会被自动确认。这是有意行为：工价库缺失不再视为需要人工确认的信号。
- **RISK-002**: 已审批单据的详情读取持久化 `flags_json`（`serializers._build_persisted_validation_for_approved`），历史数据中该 flag 仍为 warning，只读页面上可能继续显示行标签。接受，不做数据迁移；汇总条按 code 统计，对历史数据同样生效。
- **ASSUMPTION-001**: 未审批单据的详情由 `evaluate_submission_with_db` 实时重算 flags，因此 TASK-001 对现有待处理单据立即生效。

## 8. Related Specifications / Further Reading

- `docs/superpowers/specs/2026-12-19-four-layer-payroll-ocr-design.md`
- `UI_UX_DESIGN.md` §2.5、§4.2
- `plan/feature-ui-ux-polish-1.md`
