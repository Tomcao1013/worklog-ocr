---
goal: Execute the Worklog OCR 100x UI/UX & System Interaction Upgrade in Independently Verifiable Batches
version: 1.0
date_created: 2026-12-23
last_updated: 2026-12-24
owner: worklog-ocr
status: 'Completed'
tags:
  - feature
  - ux
  - frontend
  - backend
  - infrastructure
  - design
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-green)

This implementation plan operationalizes the approved blueprint [docs/superpowers/specs/2026-12-23-ui-ux-100x-blueprint.md](../docs/superpowers/specs/2026-12-23-ui-ux-100x-blueprint.md) for `worklog-ocr` (baseline commit `facfd6b`). It translates all 33 UI/UX, full-stack contract, Excel export, and desktop lifecycle improvements into 8 discrete, independently shippable and testable batches organized across three strategic stages: Phase 0 (Trust & Safety Baseline: Batches 1–3), Phase 1 (Flow-State Efficiency & Closed Loops: Batches 4–7), and Phase 2 (Precision Ceiling: Batch 8). Every batch has explicit file targets, deterministic contracts, and automated/manual verification criteria so execution can pause, review, and ship cleanly after any batch.

## 1. Requirements & Constraints

- **REQ-001**: Implement the "Quiet Precision" color and semantic contract across the entire frontend: reserve `blue-600` for primary CTAs and active workflow focus; convert top-nav active state to dark ink (`text-slate-900 font-semibold`) with a 2px bottom indicator; render user role badges as neutral monochrome chips; demote `PriceLibraryNotice` from amber warning banner to neutral gray capsule inside `ValidationBar`; promote 409 conflict banners to `rose`/`red`.
- **REQ-002**: Eliminate all silent data-loss and stale-overwrite paths across frontend and backend: explicit `deleted_record_ids` on save, `ocr_generation` stale-task guard, `editSeq` serialized save queue on frontend, `NavigationGuardContext` auto-`flushSave()` on top-nav/logout, `NarrowScreenGuard` non-destructive preservation, and in-place 401 re-authentication modal preserving in-memory dirty edits.
- **REQ-003**: Achieve zero horizontal scroll at `1280px` and `1366px` desktop viewports by slimming `RecordTable` minimum width from `760px` to `<= 660px`, freezing the 3 identity columns (`row/expand`, `emp_code`, `emp_name`), enforcing `SplitPane` dual percentage + pixel floor (`minLeftPx: 340`, `minRightPx: 660`) with `localStorage` persistence, and raising visible rows on `1366x768` from 4–8 to 12–14 rows.
- **REQ-004**: Enforce strict production cold-start guardrails: four-layer Mock mode indicators (persistent amber ribbon, upload/card badges, `[体验模拟-勿用于发薪]_` export prefix + warning row + confirmation, non-silent production default), one-time `master_data_seeded_v1` flag eliminating deleted sample resurrection, and zero automatic sample employee/price seeding in `APP_ENV=production` (`SEED_DEMO=0`).
- **REQ-005**: Enforce four-gate atomic approval verification in `backend/app/api/admin.py`: block approval if any image is `pending`/`processing`/`failed` (unless explicitly switched to manual entry), re-run live `evaluate_submission_with_db` requiring `error_count == 0`, verify `version` match, and freeze validation + evidence snapshot atomically.
- **REQ-006**: Unify scope, terminology, and honest error/state reporting across all pages: standardize on 「审核」 (replacing mixed 「复核」「复验」), unify manual change count (`modified + manually_added`), unify `VERSION` single source of truth, replace silent zero/success fallbacks with `—` + retry, fix `displayedRecords` single source of truth for batch verify (auto-skipping error rows), and align admin export counts/sorting/date-field controls.
- **REQ-007**: Upgrade Finance Workbench into a flow-state ledger: borderless 36px paper cells with focus ring, `Tab`/`Shift+Tab` business-column navigation, in-cell `Alt` image controls (`Alt+=/-/R/O/,/.`), `Shift+Space` verify-and-advance, `纸面顺序 | 分类小计 (V)` dual view toggle, `ImageViewer` viewport lock (`L`) + hold-`O` original image peek + `ResizeObserver` fit, `0ms` cached employee autocomplete, in-place row insertion, separated issue vs daily-grid expansion with one-click daily-sum sync, red-ink semantics without strikethrough, `NotePopover` auto-save via Portal, returned-item checklist with before/after receipt, and cross-submission queue with `提交并处理下一单`.
- **REQ-008**: Upgrade Admin Review & Governance into a closed-loop risk console: collapsible metrics ribbon, 7-column non-scrolling review table, 40px top Delta & Risk Ribbon (`OCR原算 → 当前金额` + max delta jump), inline cell diffs (`120 / 原 102`), risk-acknowledgement approval checklist, filter-preserving `next-pending` continuous queue, in-place 440px Master Data side drawer on `AdminReviewPage`, `export_stale` flag on revoked exported submissions, field-level import dry-run diffs with `preview_token`, business-impact threshold simulation in Settings, and Chinese entity storyline in Audit Logs.
- **REQ-009**: Separate immutable `ocr_evidence_json` from live `current_flags_json`, surface on-demand "Old Accountant Whisper Cards" (bucket confidence jump, price arbitration candidates, quantity diff one-click apply, logical breadcrumb), add `POST .../switch-to-manual`, support `extra_rotate_cw` on `re-ocr` with `?v={image_rev}` cache-busting, and upgrade `exporter.py` to a 4+1 audit-grade workbook (`01_工资明细(核对打印版)`, `02_按员工汇总`, `03_按品名与单价汇总`, `04_原始明细(可筛选导入)`, optional `05_异常与修正留痕`) with work date, review status, unapproved risk banner, Chinese audit notes, frozen headers, thousand separators, text-forced IDs, and A4 landscape repeating print headers.
- **REQ-010**: Upgrade desktop and LAN system touchpoints: localhost `/api/system/shutdown-check`, `POST /api/system/drain`, and `shutdown.token` graceful shutdown replacing blind `taskkill /F`; always display local + LAN URLs on repeated Windows start and auto-open browser; pre-upgrade changelog & confirmation; full backup script `备份全部数据.bat` (SQLite hot backup + `storage/uploads` + `.env` + restore guide); HEIC transparent transcoding; LAN QR-code mobile upload page; admin 4-step Day-1 onboarding card; and "今日收工检查" end-of-day drawer.
- **SEC-001**: Never persist plaintext payroll record drafts into long-lived `localStorage` on shared factory computers; rely on in-memory 401 re-auth modal and tab-scoped `sessionStorage` cleared immediately on save, logout, or tab close.
- **SEC-002**: Restrict `/api/system/shutdown-check`, `/api/system/drain`, and `/api/system/shutdown` to `127.0.0.1`/localhost (plus random per-run `shutdown.token` with `0600` permissions for shutdown) or authenticated `admin` role.
- **SEC-003**: Scope LAN QR-code mobile upload tokens to `(user_id, work_date, optional submission_id)` with 30-minute TTL and single-purpose upload permission (no read/admin/export access).
- **SEC-004**: Automatically redact API keys, passwords, JWT secrets, and encryption keys from any diagnostic bundle or audit log detail payload.
- **CON-001**: Do NOT introduce heavy external UI/desktop/messaging dependencies (`Ant Design`, `MUI`, `AG-Grid`, `Electron`, `Tauri`, `WebSocket`, `Redis`, `Elasticsearch`). Preserve the lightweight `React 19 + Tailwind CSS v4 + FastAPI + SQLite + openpyxl` stack.
- **CON-002**: Do NOT add dark mode or full mobile spreadsheet editing; preserve desktop-first light paper optics and keep mobile strictly limited to photo capture/upload.
- **CON-003**: Preserve strict segregation of duties: administrators review, flag, approve, reject, and edit master data, but never directly edit finance payroll line items in `AdminReviewPage`.
- **CON-004**: Keep all database migrations backward-compatible with existing SQLite `worklog.db` files via idempotent startup column/table checks (matching existing `backend/app/core/database.py` patterns).
- **GUD-001**: Maintain exact `BigInt` (`frontend/src/api/validation.ts`) parity with backend `Decimal` (`ROUND_HALF_UP`) for every derived amount and subtotal.
- **GUD-002**: Every interactive control must provide `focus-visible` styling, respect `prefers-reduced-motion`, and never auto-dismiss L2 blocking/save errors.
- **PAT-001**: Single-source-of-truth registries: `ShortcutContext` drives both key handlers and `ShortcutHelp`; `displayedRecords` drives table rows, counters, batch verify, and displayed subtotals; `VERSION` file drives FastAPI, `/api/health`, frontend footer, and release scripts.
- **PAT-002**: Two-track state persistence: immutable `ocr_evidence_json` records original OCR observations; `current_flags_json` records live business validation; approval freezes both alongside matched rate snapshots.

## 2. Implementation Steps

### Implementation Phase 1

- **GOAL-001**: **Phase 0 · Batch 1 — Backend Data Safety, Concurrency Locks, Approval Gates & Cold-Start Guardrails**. Eliminate silent data overwrite, stale OCR clobbering, sample-data resurrection, Mock payroll accidents, and unverified approvals.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | Create root `VERSION` file and wire single-source version resolution into `backend/app/core/config.py`, `backend/app/main.py` (`FastAPI(version=...)` and `/api/health`), `deploy/manage.py`, and frontend build/footer (`REQ-006`). | ✅ | 2026-12-24 |
| TASK-002 | Add `ocr_generation: int` (default `1`), `ocr_started_at: datetime | None`, and `image_rev: int` (default `1`) columns to `SubmissionImage` in `backend/app/models/models.py` with idempotent SQLite schema upgrade in `backend/app/core/database.py` (`REQ-002`, `CON-004`). | ✅ | 2026-12-24 |
| TASK-003 | Update `backend/app/services/ocr_pipeline.py` (`run_image_ocr_pipeline`) to accept `expected_generation`, double-check `img.ocr_generation == expected_generation` at start and inside final write transaction, increment `image_rev`, and update version metadata safely (`REQ-002`). | ✅ | 2026-12-24 |
| TASK-004 | Refactor `PUT /api/finance/submissions/{id}` in `backend/app/api/finance.py` and `backend/app/schemas/schemas.py` to accept explicit `deleted_record_ids: list[int]`, deleting ONLY explicitly requested IDs so unpolled newly-OCR'd records on sibling images are never silently deleted (`REQ-002`). | ✅ | 2026-12-24 |
| TASK-005 | Fix `backend/app/services/ocr_recovery.py` and `backend/app/services/serializers.py` so restart interruption reasons (`SERVER_RESTART`) are written to `ocr_raw_json` / preserved in serialized `ocr_error`, and expose `ocr_started_at`, `image_rev`, and `ocr_evidence` summary extracted from `ocr_raw_json` without being wiped by `revalidate_sheet_state` (`REQ-009`). | ✅ | 2026-12-24 |
| TASK-006 | Harden `POST /api/admin/submissions/{id}/approve` in `backend/app/api/admin.py` with four-gate atomic check: reject if any image is `pending`/`processing`/`failed` (unless manual), re-run `evaluate_submission_with_db` requiring `error_count == 0`, enforce `version` check, and freeze snapshot atomically (`REQ-005`). | ✅ | 2026-12-24 |
| TASK-007 | Add one-time `master_data_seeded_v1` marker in `backend/app/core/seed.py` and `backend/app/main.py` so deleted sample rows never resurrect on restart; skip sample employees/piece rates when `APP_ENV=production` and `SEED_DEMO=0`; expose `ocr_provider` and `is_mock_mode` in `/api/health` and `/api/auth/me` (`REQ-004`). | ✅ | 2026-12-24 |
| TASK-008 | Fix `backend/app/api/admin.py` `next-pending` to honor active queue filters and return `next_in_queue_id`, `remaining_in_queue`, `remaining_global_pending`; align `low_confidence_only` on batch export and add transparent HEIC/HEIF transcoding (optional `pillow-heif` with clear Chinese fallback error) in `backend/app/services/ocr/preprocess.py` (`REQ-006`, `REQ-008`, `REQ-010`). | ✅ | 2026-12-24 |

### Implementation Phase 2

- **GOAL-002**: **Phase 0 · Batch 2 — Frontend Zero-Loss Safety Shell, Color Constitution, 1280/1366px Zero-Scroll & Core Bug Fixes**. Deliver immediate visual calm, eliminate data loss across navigation/401/save races/undo/narrow screens, and fix high-severity UI/scope bugs.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-009 | Update `frontend/src/index.css` with global `tabular-nums lining-nums` on tables/numeric inputs, `--surface-chrome`/`--surface-ledger`/`--surface-voucher-stage` CSS tokens, contrast floor `>= slate-500`, 10px hit-area scrollbars, and `max-height: 800px` 48px header compaction (`REQ-001`, `GUD-002`). | ✅ | 2026-12-24 |
| TASK-010 | Fix `frontend/src/utils/format.ts` edge cases (`formatWaitTime`, `formatTokens`, `formatFileSize(0)`) and fix `frontend/src/utils/settings.ts` integer validation/parsing split using strict `/^-?\d+$/` + `Number.isSafeInteger` (`REQ-006`). | ✅ | 2026-12-24 |
| TASK-011 | Implement global `NavigationGuardContext` in `frontend/src/stores/navigationGuard.tsx` and wire `AppShell.tsx` nav links + logout + React Router blocker to run silent `flushSave()` on happy path and block with modal only on save failure; decouple blue overload in `AppShell.tsx` (dark-ink + 2px underline active nav, neutral role chip, 1px admin governance divider) (`REQ-001`, `REQ-002`). | ✅ | 2026-12-24 |
| TASK-012 | Upgrade `frontend/src/stores/auth.tsx`, `frontend/src/api/client.ts`, `frontend/src/App.tsx`, and `frontend/src/pages/login/LoginPage.tsx`: distinguish 401 vs network/5xx on `/me` boot, preserve `?next=` deep links, add in-place 401 Re-Auth Modal preserving dirty workbench state (`SEC-001`), parse 429 `Retry-After` countdown, translate 422 Pydantic errors to Chinese row pointers, and add layered `AbortController` timeouts (`REQ-002`, `REQ-006`). | ✅ | 2026-12-24 |
| TASK-013 | Refactor `frontend/src/components/ui/Toast.tsx` (move to `bottom-4 right-4`, hover pause, deduplication, `duration: 0` sticky L2 errors with retry/undo, `aria-live`), `Modal.tsx` (safe Cancel default focus on `intent="danger"`, pointerdown+pointerup backdrop check, fixed header/footer scroll, `dismissible`), and `NarrowScreenGuard` (preserve mounted subtree without unmounting edits) (`REQ-002`, `GUD-002`). | ✅ | 2026-12-24 |
| TASK-014 | Create central `ShortcutContext` in `frontend/src/utils/keyboard.ts` and refactor `frontend/src/components/workbench/ShortcutHelp.tsx` to render strictly from currently enabled registered shortcuts (eliminating readonly drift and adding `SplitPane` shortcuts); add persistent Mock-mode amber ribbon across `AppShell.tsx` (`REQ-004`, `PAT-001`). | ✅ | 2026-12-24 |
| TASK-015 | Upgrade `frontend/src/components/layout/SplitPane.tsx` (`minLeftPx: 340`, `minRightPx: 660`, `localStorage` per-page persistence, `setPointerCapture` + `pointercancel/blur` cleanup, RAF CSS variable drag, transient ratio HUD) and slim `RecordTable.tsx` min-width to `<= 660px` with frozen 3 identity columns (`REQ-003`). | ✅ | 2026-12-24 |
| TASK-016 | Fix P0 workbench & admin correctness bugs: `editRevisionRef` serialized save queue + explicit `deleted_record_ids` + undo epoch fence; lift `displayedRecords` single source of truth so batch verify matches visible scope and skips error rows; remove silent file filtering on upload; demote `PriceLibraryNotice` into neutral gray capsule inside `ValidationBar`; upgrade 409 banner to `rose` with field-diff preview and honest reload; fix `NotePopover` auto-save + Portal; fix `ImageViewer` `ResizeObserver` fit + `?v={image_rev}` + hide readonly re-OCR; fix `AdminSubmissionsPage` real export count, explicit date-field dropdown, honest failure `—` states, and unified 「审核」 terminology (`REQ-001`, `REQ-002`, `REQ-006`). | ✅ | 2026-12-24 |

### Implementation Phase 3

- **GOAL-003**: **Phase 0 · Batch 3 — Audit-Grade Excel Baseline & Safe Desktop Shutdown / Full Backup Scripts**. Establish trustworthy payroll Excel deliverables and replace destructive desktop shutdown/backup workflows.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-017 | Upgrade `backend/app/services/exporter.py`: add `工作日期`, `审核状态`, `审核时间` columns; insert top amber risk banner whenever any non-approved record is included (adjusting formula row offsets); add `[体验模拟-勿用于发薪]_` filename prefix + header warning in Mock mode; generate semantic archive filenames; fix Sheet 3 unit grouping so mixed units are never summed; translate English flag codes + `ocr_snapshot` diffs into plain Chinese notes (`REQ-004`, `REQ-009`). | ✅ | 2026-12-24 |
| TASK-018 | Add audit-grade `openpyxl` formatting in `backend/app/services/exporter.py`: freeze header panes, `#,##0.00` money / `#,##0.##` quantity / `0.00##` price formats, explicit text format on employee/sheet IDs, wrapped text + dynamic row heights on notes, A4 landscape `fitToWidth=1` + `print_title_rows` repeating headers + footer timestamps/page numbers (`REQ-009`). | ✅ | 2026-12-24 |
| TASK-019 | Add localhost/admin-gated `GET /api/system/shutdown-check`, `POST /api/system/drain`, and token-authenticated `POST /api/system/shutdown` (writing per-run `storage/run/shutdown.token`) in `backend/app/api/system.py` and register in `backend/app/main.py` with in-memory active-user tracking (`REQ-010`, `SEC-002`). | ✅ | 2026-12-24 |
| TASK-020 | Update `deploy/manage.py`, `worklog.sh`, `deploy/win/启动服务.bat`, `deploy/win/关闭服务.bat`, `deploy/win/更新版本.bat`, `deploy/win/回滚版本.bat`, and add `deploy/win/备份全部数据.bat`: always display local + LAN URLs on repeated Windows start; call `/api/system/shutdown-check` before stop/upgrade and use graceful shutdown before `taskkill /F` fallback; show version changelog & confirm before upgrade; state data preservation before rollback; package SQLite hot backup + `storage/uploads` + `.env` + restore instructions in full backup (`REQ-010`). | ✅ | 2026-12-24 |

### Implementation Phase 4

- **GOAL-004**: **Phase 1 · Batch 4 — Finance Flow-State Workbench & Continuous Queue**. Deliver the flagship keyboard-driven paper-to-ledger editing experience and zero-friction multi-batch workflow.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-021 | Restyle `frontend/src/components/workbench/RecordTable.tsx` to "Borderless Ledger" (36px compact rows, hairline focus box, orthogonal red-ink no-strikethrough badge, amber corner fold for altered cells, 2px left violet-slate bar for manual edits) and compress `SheetHeaderCard.tsx` to a 44px single-line header with local `BigInt` live reconciliation and safe `主单价同步` preview popover (`REQ-001`, `REQ-007`, `GUD-001`). | ✅ | 2026-12-24 |
| TASK-022 | Implement full keyboard ergonomics in `RecordTable.tsx` & `FinanceWorkbenchPage.tsx`: `Tab`/`Shift+Tab` pure business-column loop, `Esc` two-step revert/exit, in-cell `Alt+=/-/R/O/,/.` image controls, `Shift+Space` verify-and-advance, `Alt+J/K` next unverified row, and `纸面顺序 | 分类小计 (V)` dual view mode with explicit dual-scope footer totals and split mixed units (`REQ-007`). | ✅ | 2026-12-24 |
| TASK-023 | Separate issue details expansion from daily-cell matrix expansion (accordion mode), add one-click `[同步日格合计到行数量]`, add `0ms` cached active-employee autocomplete (`code`/`name`/initials) with instant unknown-code highlight, add insert-above/insert-below/duplicate-row + inline process switcher, and pin newly added rows when `onlyIssues` filter is active (`REQ-007`). | ✅ | 2026-12-24 |
| TASK-024 | Upgrade `ImageViewer.tsx` with Viewport Lock (`L`), hold-`O` / toggle `[识别图 | 高清原图]`, active-row micro anchor badge, toggleable horizontal reading guide (`G`), thumbnail `N/M` counter + auto-scroll + distinct OCR-failed vs error vs verified-complete badges, and drag-and-drop append on the viewer canvas (`REQ-007`). | ✅ | 2026-12-24 |
| TASK-025 | Upgrade `PriceLibraryNotice.tsx` into a 420px comparison popover (grouped by product+process with calculated ¥ impact and batch-apply), convert `ReviewTimeline.tsx` into a 360px reverse-chronological right overlay drawer, build returned-submission checklist with `returnedBaseline` auto-check and before/after receipt, and add finance cross-batch queue (`‹ 3/12 ›`, `Alt+N` next incomplete image, `提交并处理下一单` primary submit action, and `FinanceSubmissionsPage.tsx` `verified_count` progress bars + quick filters) (`REQ-007`). | ✅ | 2026-12-24 |

### Implementation Phase 5

- **GOAL-005**: **Phase 1 · Batch 5 — Admin Risk Console, Amount Delta Lens, In-Place Master Data Drawer & Audit Storyline**. Transform admin governance into a single-screen, closed-loop decision instrument.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-026 | Refactor `frontend/src/pages/admin/AdminSubmissionsPage.tsx`: collapse `MetricsOverview` into an on-demand top bar capsule, move `本次已审` into a `userId`-scoped right drawer, condense the 13-column wide table into a 7-column non-scrolling ledger table with 3-tier risk badge, expose `triage`/`low_confidence_only`/`export_stale` filter chips, and pass active sort to batch export (`REQ-008`). | ✅ | 2026-12-24 |
| TASK-027 | Add `export_stale: bool` to `Submission` in `backend/app/models/models.py` / `backend/app/api/admin.py` (set `True` when an exported submission is reopened, reset `False` on next approved export) and wire the `旧导出已失效` badge + `需重导` filter (`REQ-008`). | ✅ | 2026-12-24 |
| TASK-028 | Upgrade `frontend/src/pages/admin/AdminReviewPage.tsx`: add 40px top Delta & Risk Ribbon (`OCR原算 → 当前金额`, net delta, max-delta jump, explicit `整单` vs `当前图` scope switcher), render inline two-line cell diffs (`120 / 原 102`) in readonly `RecordTable.tsx`, upgrade Approve Modal into a Risk Sign-off Checklist persisted to audit logs, add queue progress anchor preserving admin view preferences across submissions, and convert reject quick-phrases to non-repeating toggles (`REQ-008`, `CON-003`). | ✅ | 2026-12-24 |
| TASK-029 | Build in-place 440px Master Data side drawer triggered directly from `AdminReviewPage` price notices (pre-filled with product/process/workshop + affected pending count + approved-frozen assurance, triggering live revalidation on save), upgrade `AdminMasterDataPage.tsx` import dry-run with field-level before/after diffs + `preview_token` + filtered export + workshop `Combobox` (`REQ-008`). | ✅ | 2026-12-24 |
| TASK-030 | Upgrade `AdminUsersPage.tsx` (admin privilege impact card, upfront session-invalidation notice, self-reset redirect to change-password, search/role/status filters), `AdminSettingsPage.tsx` (recent-sample threshold impact preview endpoint, inherited fallback value preview, fix test-connection draft bug, 2-action API key bar, pre-save Diff modal + route blocker), and `AdminAuditLogsPage.tsx` (search by `submission_no`/`resource_id`/`keyword` synced to URL, Chinese field-diff table above collapsible JSON, clickable entity links + full single-submission storyline timeline, `actor_name_snapshot` column) (`REQ-008`, `SEC-004`). | ✅ | 2026-12-24 |

### Implementation Phase 6

- **GOAL-006**: **Phase 1 · Batch 6 — Dual-Track Evidence Contract, On-Demand Whisper Cards, Manual Escape Hatch & 4+1 Excel**. Unlock the backend's latent reconciliation intelligence without visual clutter and finalize the audit-grade workbook.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-031 | Persist dedicated read-only `ocr_evidence_json` on `SubmissionImage` and `WorkRecord` in `backend/app/models/models.py`, `backend/app/services/reconcile/engine.py`, and `backend/app/services/serializers.py` (preserving `document_confidence`, `red_ink_candidates`, `price_source`, `price_arbitration`, `confidence_breakdown`, `bottom_total_altered`) completely isolated from `revalidate_sheet_state` (`REQ-009`, `PAT-002`). | ✅ | 2026-12-24 |
| TASK-032 | Build on-demand "Old Accountant Whisper Cards" in `frontend/src/components/workbench/`: click `低置信` to jump/pulse exact lowest-confidence daily cell, open unified Price Evidence Card with candidate switch, open Quantity Reconciliation Card with `[改用日格求和]` one-click action, render honest logical coordinate breadcrumbs (`第 3 张 · 底部工序区 · 第 2 组`), add duplicate-sheet side-by-side link, and add `rule_change_notice` banner when master data/settings changed since last save (`REQ-009`). | ✅ | 2026-12-24 |
| TASK-033 | Implement `POST /api/finance/submissions/{id}/images/{img_id}/switch-to-manual` (unblocking `OCR_FAILED` while retaining audit evidence), add `extra_rotate_cw` support on `re-ocr` (rebuilding `proc` from lossless `orig` and incrementing `image_rev`), add frontend rotate-intent capsule (`按当前方向重新识别`), add 3-way conflict auto-merge for non-overlapping 409 edits, and show honest 5-state verification breakdown (`系统无异常` vs `人工已核对` vs `异常已确认`) (`REQ-009`). | ✅ | 2026-12-24 |
| TASK-034 | Complete `4+1` workbook sheets in `backend/app/services/exporter.py`: add `04_原始明细(可筛选导入)` (zero subtotal rows, AutoFilter, frozen header/IDs) reusing existing `detail_rows`, add conditional `05_异常与修正留痕` audit sheet (when any edit/flag exists), and add cross-workshop/multi-unit honesty notes on `02_按员工汇总` (`REQ-009`). | ✅ | 2026-12-24 |

### Implementation Phase 7

- **GOAL-007**: **Phase 1 · Batch 7 — LAN QR Mobile Upload, Day-1 Onboarding Card, End-of-Day Check & First-Run Polish**. Close the physical factory-to-payroll loop for non-technical staff.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-035 | Implement LAN QR-code mobile upload: add short-lived (30-min) scoped upload token endpoints in `backend/app/api/finance.py` (`SEC-003`), build a minimal mobile capture/upload single-page view (`/m/upload`, `<200` lines, `capture="environment"` + multi-select + 3 framing micro-tips), and add QR modal + 3s auto-receive polling in `FinanceWorkbenchPage.tsx` (`REQ-010`, `CON-002`). | ✅ | 2026-12-24 |
| TASK-036 | Build Admin Day-1 4-step collapsible onboarding card (derived dynamically from backend `onboarding_status`: change initial password → configure real OCR + live 1-sheet test upload → import formal employees/rates → create finance account; auto-hides once complete) and add one-click clear for legacy sample rows (`REQ-004`, `REQ-010`). | ✅ | 2026-12-24 |
| TASK-037 | Build Admin 「今日收工检查」 drawer (consuming `/api/system/shutdown-check` + today's draft/pending/unexported summary + one-click SQLite hot backup + localhost graceful stop button), add 「一键复制给财务的访问名片」 card, add role-specific 「1 分钟速查」 help drawer, and add clear export receipt summary + graceful disconnect/maintenance banner (`REQ-010`). | ✅ | 2026-12-24 |
| TASK-038 | Polish Windows release ergonomics in `deploy/manage.py` and `.github/workflows/release.yml`: auto-open browser on Windows start (configurable via `WORKLOG_NO_OPEN=1`), defer GitHub/PAT prompt during `init`, offer UAC one-click `-Profile Private` firewall setup, support drag-and-drop offline ZIP upgrade, add `server.log` 5MB rotation, and bundle a 1-page Chinese Quick-Start Card inside Release ZIPs (`REQ-010`). | ✅ | 2026-12-24 |

### Implementation Phase 8

- **GOAL-008**: **Phase 2 · Batch 8 — Precision Ceiling & Long-Term Ergonomics**. Deliver surgical visual-coordinate spotlighting, fuzzy employee suggestions, large-batch memory hygiene, and diagnostic ergonomics.

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-039 | Extend OCR extraction schema (`backend/app/services/ocr/schema.py`, `skills/04_output_contract.md`) with optional normalized `bbox_norm: [x1, y1, x2, y2]` (`0..1000` on `proc` image) and wire `ImageViewer.tsx` surgical spotlight (12% outer dim on active row/cell only, click-image-to-select-row, auto-zoom on low-confidence jump) (`REQ-007`, `REQ-009`). | ✅ | 2026-12-24 |
| TASK-040 | Add deterministic OCR-confusable (`O↔0`, `I/l↔1`, `S↔5`, `B↔8`) + edit-distance `<= 1` top-3 employee suggestions in `backend/app/services/reconcile/employee_matcher.py` (never auto-replacing, human-confirmed only), plus alias-rule 1-line live tester in `AdminMasterDataPage.tsx` and 1-click previous-version config rollback in `AdminSettingsPage.tsx` (`REQ-008`, `REQ-009`). | ✅ | 2026-12-24 |
| TASK-041 | Add `IntersectionObserver` thumbnail lazy-loading + 8-image LRU Blob URL eviction in `ImageViewer.tsx`, hover首图 thumbnail preview + cross-detail search in `FinanceSubmissionsPage.tsx`, free-cell issue pinning on `AdminReviewPage.tsx`, and one-click redacted diagnostic bundle export in `AdminSettingsPage.tsx` (`REQ-007`, `REQ-008`, `SEC-004`). | ✅ | 2026-12-24 |

## 3. Alternatives

- **ALT-001**: **Wrapping the application in Electron / Tauri with a native system tray app**. Rejected because custom unsigned Windows executables trigger SmartScreen/Defender false positives in factory offices, bloat distribution size, and break the portable folder migration model. Lightweight `.bat`/`.command` scripts backed by localhost `/api/system/*` endpoints deliver 95% of the safety at zero packaging risk.
- **ALT-002**: **Replacing the native `<table>` workbench with AG-Grid / Handsontable**. Rejected because batches contain 50–300 rows where native React `<table>` with explicit keyboard focus management and custom accordion rows is fast, accessible, lighter to bundle, and easier to maintain.
- **ALT-003**: **Adding WebSocket / Redis / CRDT real-time collaboration**. Rejected because target teams are ≤20 LAN users with single-clerk-per-batch editing; explicit `deleted_record_ids`, `ocr_generation`, `editSeq`, and 3-way field merge solve every real concurrency hazard without new infrastructure dependencies.
- **ALT-004**: **Persisting full dirty payroll drafts in `localStorage` across sessions**. Rejected due to payroll confidentiality risks on shared office computers; in-place 401 re-auth modal + tab-scoped `sessionStorage` provides zero-loss protection without leaking salary data after logout.
- **ALT-005**: **Implementing Dark Mode**. Rejected because scanned/photographed factory paper worklogs are predominantly bright white pages; dark chrome around bright white scans increases glare and eye strain during 8-hour verification shifts.

## 4. Dependencies

- **DEP-001**: Existing Python backend stack (`FastAPI`, `SQLAlchemy`, `Pydantic`, `openpyxl`, `Pillow`, `pytest`) in `backend/pyproject.toml`.
- **DEP-002**: Optional lightweight dependency `pillow-heif` in `backend/pyproject.toml` for transparent iPhone HEIC/HEIF transcoding (with graceful Chinese guidance fallback if unavailable on a platform).
- **DEP-003**: Existing React frontend stack (`React 19`, `TypeScript`, `React Router`, `Tailwind CSS v4`, `lucide-react`, `Vite`) in `frontend/package.json`.
- **DEP-004**: Lightweight client-side QR code SVG generator (e.g., zero-network `qrcode` or tiny SVG matrix generator) in `frontend/package.json` for Batch 7 (`TASK-035`) LAN QR mobile upload.
- **DEP-005**: Existing `deploy/manage.py` Python standard library runtime and Windows PowerShell (`Get-NetTCPConnection`, `New-NetFirewallRule`) for Batch 3 and Batch 7 desktop scripts.

## 5. Files

- **FILE-001**: `VERSION`, `backend/app/core/config.py`, `backend/app/core/database.py`, `backend/app/core/seed.py`, `backend/app/main.py` — single-source version, idempotent schema additions, production seed guardrails, and system router registration.
- **FILE-002**: `backend/app/models/models.py`, `backend/app/schemas/schemas.py`, `backend/app/services/serializers.py` — `ocr_generation`, `ocr_started_at`, `image_rev`, `ocr_evidence_json`, `export_stale`, `actor_name_snapshot`, and dual-track response contracts.
- **FILE-003**: `backend/app/api/finance.py`, `backend/app/api/admin.py`, `backend/app/api/admin_settings.py`, `backend/app/api/master_data.py`, `backend/app/api/files.py`, `backend/app/api/system.py` (new) — explicit `deleted_record_ids`, `switch-to-manual`, `extra_rotate_cw`, four-gate atomic approval, filtered `next-pending`, `preview_token`, mobile QR upload endpoints, and localhost graceful shutdown endpoints.
- **FILE-004**: `backend/app/services/ocr_pipeline.py`, `backend/app/services/ocr_recovery.py`, `backend/app/services/ocr/preprocess.py`, `backend/app/services/ocr/schema.py`, `backend/app/services/reconcile/engine.py`, `backend/app/services/reconcile/employee_matcher.py`, `backend/app/services/validation.py` — generation locks, restart error preservation, HEIC transcoding, dual-track evidence, optional `bbox_norm`, and fuzzy employee candidates.
- **FILE-005**: `backend/app/services/exporter.py` — audit-grade 4+1 Excel workbook, risk banners, Mock watermark, unit-safe aggregations, Chinese audit notes, and print formatting.
- **FILE-006**: `frontend/src/index.css`, `frontend/src/App.tsx`, `frontend/src/stores/auth.tsx`, `frontend/src/stores/navigationGuard.tsx` (new), `frontend/src/api/client.ts`, `frontend/src/api/endpoints.ts`, `frontend/src/api/types.ts` — visual tokens, zero-loss navigation & 401 re-auth, error translation, 429 countdown, and API client contracts.
- **FILE-007**: `frontend/src/components/layout/AppShell.tsx`, `frontend/src/components/layout/SplitPane.tsx`, `frontend/src/components/ui/{Button,Badge,Modal,Toast,EmptyState,SortableTh,TriageSummaryText}.tsx`, `frontend/src/components/ui/{Input,PasswordInput,FormField}.tsx` (new), `frontend/src/utils/{format,keyboard,settings,workbenchHistory,recentlyReviewed,reviewFilters}.ts` — shell ergonomics, feedback lifecycle, single-source shortcut registry, and formatting fixes.
- **FILE-008**: `frontend/src/pages/login/LoginPage.tsx`, `frontend/src/pages/finance/FinanceSubmissionsPage.tsx`, `frontend/src/pages/finance/FinanceWorkbenchPage.tsx`, `frontend/src/pages/mobile/MobileUploadPage.tsx` (new), `frontend/src/components/workbench/{ImageViewer,RecordTable,SheetHeaderCard,ValidationBar,PriceLibraryNotice,NotePopover,ReviewTimeline,ShortcutHelp}.tsx` — finance flow-state workbench, whisper cards, and LAN mobile capture page.
- **FILE-009**: `frontend/src/pages/admin/{AdminSubmissionsPage,AdminReviewPage,AdminMasterDataPage,AdminUsersPage,AdminSettingsPage,AdminAuditLogsPage}.tsx` — admin risk console, Delta Ribbon, inline diff, in-place master data drawer, onboarding card, end-of-day check drawer, and audit storyline.
- **FILE-010**: `worklog.sh`, `deploy/manage.py`, `deploy/win/{启动服务,关闭服务,更新版本,回滚版本,初始化安装}.bat`, `deploy/win/备份全部数据.bat` (new), `.github/workflows/release.yml` — desktop lifecycle, graceful drain/shutdown, transparent upgrade/rollback, full backup, and release packaging.

## 6. Testing

- **TEST-001**: **Backend Concurrency & Safety Tests** (`backend/tests/test_concurrency_and_safety.py`, new + existing `test_optimistic_lock_and_counters.py`, `test_files_thumb_and_recovery.py`): verify explicit `deleted_record_ids` never deletes sibling-image OCR records, stale `ocr_generation` writes abort cleanly, restart recovery preserves `SERVER_RESTART` error text, and `switch-to-manual` unblocks submission while preserving evidence.
- **TEST-002**: **Backend Approval Gate, Seed Guardrail & Queue Tests** (`backend/tests/test_admin_review_flow.py`, `test_models_and_seed.py`, `test_master_data_upgrade.py`): verify approval rejects `pending`/`processing`/`failed` images and `error_count > 0`, `master_data_seeded_v1` prevents resurrected sample rows after delete + restart, production seed skips demo employees/rates, `next-pending` stays within filtered queue, `export_stale` toggles on reopen/re-export, and `preview_token` rejects drifted imports.
- **TEST-003**: **Backend Excel Export & Evidence Tests** (`backend/tests/test_master_data_and_export.py`, `test_reconcile_engine.py`): verify `openpyxl` output contains work date/status/audit time, amber risk banner when non-approved rows included, Mock prefix + warning, `04_原始明细(可筛选导入)` zero-subtotal structure, `05_异常与修正留痕` Chinese notes, unit-separated Sheet 3 totals, frozen panes, and print setup; verify `ocr_evidence_json` survives `revalidate_sheet_state`.
- **TEST-004**: **Backend System Shutdown & Mobile Token Tests** (`backend/tests/test_deploy_manage.py`, `test_system_lifecycle.py` new): verify localhost/admin access control on `/api/system/shutdown-check` and `drain`, `shutdown.token` validation, 30-min mobile upload token scoping/expiry (`SEC-003`), and HEIC transcoding/fallback.
- **TEST-005**: **Frontend Typecheck, Unit & Build Verification**: run `npm --prefix frontend run build` (TypeScript strict check + Vite production bundle) plus focused unit tests (`vitest` or node test runner) covering `format.ts`, `settings.ts` strict integer parsing, `workbenchHistory.ts` epoch fence, 409 3-way merge helper, `ShortcutContext` filtering, and `displayedRecords` batch-verify scope.
- **TEST-006**: **End-to-End Visual & Ergonomic Smoke Checklist** (per completed batch): verify zero horizontal scroll at `1280×800` and `1366×768`, 12+ visible rows in Finance Workbench, in-place 401 re-auth without data loss, `Tab`/`Alt`/`Shift+Space`/`V`/`L`/`O` keyboard flow, admin Delta Ribbon + side master-data drawer, and desktop start/stop/full-backup dry runs.

## 7. Risks & Assumptions

- **RISK-001**: Changing `PUT /api/finance/submissions/{id}` to require explicit `deleted_record_ids` could break existing tests or callers that assume omitted records are deleted. **Mitigation**: support a documented contract transition where omitting `deleted_record_ids` falls back only when explicitly flagged legacy or update all frontend callers and backend tests atomically in Batch 1/2.
- **RISK-002**: `pillow-heif` native wheels may be unavailable or require extra build tools on certain Windows Python environments. **Mitigation**: declare as optional/soft-imported dependency with tested Windows wheel availability and a clear Chinese conversion fallback message when absent.
- **RISK-003**: Adding `bbox_norm` to the Vision OCR prompt (Batch 8) may slightly increase output tokens or reduce extraction accuracy on low-resolution scans. **Mitigation**: isolate `bbox_norm` to Phase 2 (`TASK-039`), make the field strictly optional, and gate rollout on `backend/eval/run_eval.py` golden benchmark regression checks.
- **RISK-004**: In-place 401 Re-Auth Modal + `NavigationGuardContext` could interfere with multi-tab logout if not synchronized. **Mitigation**: wire `window` `storage` events in `auth.tsx` so cross-tab logout freezes mutations cleanly while preserving any unsaved tab edits behind re-auth.
- **ASSUMPTION-001**: Target production deployment remains single-host LAN (`<= 20` concurrent users) running SQLite WAL mode with periodic manual/scripted backups to USB/NAS.
- **ASSUMPTION-002**: Finance and Admin users operate primarily on `1280×720` to `1920×1080` desktop/laptop browsers (Chrome/Edge/Safari), while mobile devices are on the same company Wi-Fi subnet when using LAN QR photo upload.
- **ASSUMPTION-003**: Existing backend test suite (`cd backend && uv run pytest`) passes on baseline `facfd6b` and remains the mandatory regression gate after every backend batch.

## 8. Related Specifications / Further Reading

- [Worklog OCR 全系统 UI/UX 与用户交互 100 倍优化总蓝图](../docs/superpowers/specs/2026-12-23-ui-ux-100x-blueprint.md)
- [Worklog OCR 设计总纲](../DESIGN.md)
- [Worklog OCR UI/UX 设计规范](../UI_UX_DESIGN.md)
- [Admin 管控能力 PRD](../docs/superpowers/specs/2026-12-19-admin-control-and-ux-prd.md)
- [显示内容、界面与交互体验打磨 PRD](../docs/superpowers/specs/2026-12-20-ui-ux-polish-prd.md)
- [Windows 局域网发布基建计划](./infrastructure-windows-lan-release-1.md)
