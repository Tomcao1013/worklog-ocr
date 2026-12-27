---
goal: 'Worklog OCR Web 工作体验升级：按任务重排页面，按场景引导，精确处理待办'
version: '1.0'
date_created: 2026-12-25
last_updated: 2026-12-25
owner: worklog-ocr
status: 'Completed'
tags: [upgrade, ux, frontend, backend, design]
---

# Introduction

![Status: Completed](https://img.shields.io/badge/status-Completed-brightgreen)

执行 [Web 工作体验升级 PRD](../docs/superpowers/specs/2026-12-25-web-workspace-ux-prd.md)。四个阶段按序验收，不修改上一版已完成计划。表格中「前置：无」指仅依赖本阶段入口；同阶段其余依赖按任务号给出。任务中的 `F/` = `frontend/src/`，`B/` = `backend/app/`，行号是立项时定位锚点，以符号为准。新名字表示本计划拟新增的契约。完成栏、日期留空代表未实施；取得对应测试证据后填写完成标记与 YYYY-MM-DD。

## 1. Requirements & Constraints

- **REQ-001**: 统一视觉规格、金额格式和首页/表单、列表、分屏三类布局；桌面首屏主操作可见。
- **REQ-002**: 横向角色导航、账户菜单和安全横幅；低频入口迁移完成后删除两个旧抽屉。
- **REQ-003**: 账号按角色跨设备记忆进度，设备提示隔离；管理员上线准备独立判定。
- **REQ-004**: 任务内短提示、可回看指南、现有快捷键帮助；错误直接提供解决动作。
- **REQ-005**: 财务首页按实际数据切换双栏或单栏，我的提交支持继续处理与恢复。
- **REQ-006**: 审核概览、筛选、列表、队列、导出口径一致，区分待导出与需重导。
- **REQ-007**: 拆分业务、名片、备份和维护，不丢失任何入口或保护。
- **REQ-008**: 仅落实原提案 §8.2 异常处理与 §8.3 保存状态；审核风险和连续处理沿用现有交互。
- **REQ-009**: 统一加载、反馈、空态、恢复、键盘与减少动画行为。
- **REQ-010**: 登录、基础资料、账号、设置、审计、手机、导出回执和业务文案一起交付。
- **CON-001**: 原 §8.1 整节不实施。不得改变 `SplitPane`、`ImageViewer`、`RecordTable` 的图表联动、坐标、自动定位、当前行/字段专属强调、金额前后值展示或模式切换追踪。全局样式不得间接改变这些行为；既有能力不删除。异常卡可展示业务参考价，不扩展为通用编辑差异。
- **CON-002**: 不改计薪、审批规则、文件格式、桌面脚本或部署拓扑；不引入 UI 框架、指纹识别、独立首页或全局轮询收工检查。前后端配套发布。
- **SEC-001**: 服务端始终按当前登录身份授权；财务仅访问本人数据，管理员不可读取草稿明细。停服及暂停/恢复上传保持部署本机限制和最终安全复查，不能只隐藏按钮。禁止把密码、令牌、工单内容写入偏好键或名片。
- **GUD-001**: 继续 React 19、TypeScript、Tailwind v4、lucide-react、FastAPI 和 SQLAlchemy；复用现有 API 客户端、错误翻译、导航守卫、格式化和测试运行器。保留原本键盘和鼠标两种操作路径。
- **PAT-001**: 先提供目标入口，再原子切换导航。每次变更同一提交更新直接调用方、类型及既有测试。每阶段验收覆盖新增行为及其调用方，失败不标完成；阶段内可审阅但不独立上线不完整迁移。

## 2. Implementation Steps

### Implementation Phase 1

- **GOAL-001**: 建立视觉基线、账户导航与两个任务首页。入口：当前主线；出口：TEST-001、TEST-002、TEST-003 通过，旧帮助和维护能力在替代入口就绪前仍可达。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-001 | 前置：无。按 TEST-001 在隔离库记录两角色首页、详情、过滤列表、空库与分屏现状，保存截图与交互记录到验收附件。以 `F/components/layout/SplitPane.tsx`、`F/components/workbench/{ImageViewer,RecordTable}.tsx` 为 CON-001 只读基线；核对 `UI_UX_DESIGN.md` 的现行数值规则。 | ✅ | 2026-12-25 |
| TASK-002 | 前置：TASK-001。REQ-001、REQ-009：在 `F/index.css` 和 `F/components/ui/{Button,Badge,Modal,Toast,EmptyState}.tsx` 定义作用域样式；新增 `F/components/layout/PageFrame.tsx` 的 `PageFrame`（form、list）。低饱和蓝、冷灰白，标题 20/22、区标题 16、正文 14、表格 13、辅助 12、核心金额 24px；控件 36、行最小 48、内距 16/20、组距 20/24、控件/面板圆角 6/10px。宽度 <1024、1024–1599、≥1600 时边距 16/24/32；form 上限 1152/大屏 1280，list 1440/大屏 1600。分屏不套容器。复用 `F/utils/format.ts`，金额等宽右对齐，不改变单价精度。统一悬停、按下、防连点、150ms 过渡、减少动态、焦点归还和忙碌提示。 | ✅ | 2026-12-25 |
| TASK-003 | 前置：TASK-002。REQ-002：`F/components/layout/AppShell.tsx:166–317` 保留角色路由、状态徽标和横幅，加入简洁图标、基础资料名称与姓名/角色菜单，收纳版本、密码、退出；用现有 `requestNavigation` 保护退出。暂把原帮助、管理员维护入口放进菜单过渡，不产生第二份入口。改密可从上线准备直接调用。 | ✅ | 2026-12-25 |
| TASK-004 | 前置：TASK-001。REQ-005：检查 `B/api/finance.py:get_my_summary` 与 `B/schemas/schemas.py`，复用原列表投影，补齐退回摘要、备注、编辑时间和 `recent`（本人按最近更新时间及 id 降序，最多 3 条；仅无待处理和等待项时查）。原月度汇总、可见范围和分页入口不变；为新账号和跨账号写 TEST-002。 | ✅ | 2026-12-25 |
| TASK-005 | 前置：TASK-003、TASK-004。REQ-005：同步 `F/api/{types,endpoints}.ts`。改 `F/pages/finance/FinanceWorkbenchPage.tsx:2266–2343,2973–3126` 首页分支与 `FinanceHomeSummary`，≥1280px 用 7:5 网格，整合日期、备注、拖入、粘贴、选图和扫码；右栏退回原因优先，草稿、等待、本月依次排列。无待办用历史与月汇总，无历史用单栏拍摄示例，窄屏提供退回锚点。保留多选、格式、15 MB 限制与真实失败状态。 | ✅ | 2026-12-25 |
| TASK-006 | 前置：TASK-001。REQ-006：在 `B/services/serializers.py:545` 复用 `load_exported_at_map` 的逐单导出审计条件，抽取按资源分组取最大时间的 SQL 子查询。`B/api/admin.py:_admin_query,get_admin_stats,list_admin_submissions,export_filtered_submissions` 与 `B/api/system.py:shutdown_check` 共用谓词：已通过且（无导出记录、最近导出早于本次审核、或 `export_stale` 为真）为待导出；其中有历史导出且失效为需重导。未通过单强制导出不得抵消后续重审。分组后外连接，统计和筛选在分页前执行，禁止逐单查询。保留旧 `export_stale_only` 语义，新增互斥 `export_scope=due` 或 `stale`，同时传两种筛选返回 422。 | ✅ | 2026-12-25 |
| TASK-007 | 前置：TASK-006。REQ-006：`B/schemas/schemas.py:AdminStats` 与 `B/api/admin.py:get_admin_stats` 增加 `export_due_count`、`reexport_due_count`、`business_date`、`today_drafts`、`today_pending`、`today_unexported`。全局待办无日期限制；今日提交使用业务日当地零时至下一日零时左闭右开，今日记账用 `work_date`。共用 `B/api/system.py:shutdown_check` 今日汇总计算，不依赖停服权限。只返草稿计数。验证 TEST-003。 | ✅ | 2026-12-25 |
| TASK-008 | 前置：TASK-005、TASK-007。REQ-006：贯通 `F/api/{types,endpoints}.ts`、`F/utils/reviewFilters.ts` 的解析、构建、请求和导出，补 `export_scope`；在 `F/pages/admin/AdminSubmissionsPage.tsx:234–329,611–870` 调整 `MetricsOverview`、`segments`、`handleKpiClick`。概览为待审核/待导出/已退回/今日提交，重导是子集；内联展开今日记账明细，诊断收纳成本、修正率和识别失败张数。点击概览替换冲突筛选，页码归一，用服务器业务日；显式 URL 和返回优先，否则首入待审核。保留上一次查询供返回。 | ✅ | 2026-12-25 |
| TASK-009 | 前置：TASK-008。REQ-006、REQ-009：同页按概览、页签及筛选、表格重排。保留搜索、日期、上传人，折叠低频条件并外显可清除标签，保留最近已审与原导出范围确认。主动作按队列为开始审核、导出、重导或查看退回原因。无匹配清筛、无待审查看全部；待审及待导出由正归零才短提示；加载失败不宣称完成。同步刷新列表与统计，忽略旧请求结果。 | ✅ | 2026-12-25 |

### Implementation Phase 2

- **GOAL-002**: 完成教学、帮助与收工职责迁移。入口：GOAL-001；出口：TEST-004、TEST-005 通过；两个旧抽屉及其依赖全部切换，无功能孤岛。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-010 | 前置：无。REQ-003：在 `B/models/models.py` 新增 `UserGuideProgress`，联合主键 `user_id,role`；`step` 取 `new,started,uploaded,completed`，另存 `skipped` 布尔值。由 `B/main.py:lifespan` 的 `create_all` 建表；首次引入时以 `AppSetting` 一次性事务标记，在旧库启动且播种前给已有账号当前角色登记 `started`，有本人历史提交或审核决定者标 `completed`。新库不预写进度，重复启动不重置，新角色独立。 | ✅ | 2026-12-25 |
| TASK-011 | 前置：TASK-010。REQ-003：`B/api/auth.py` 增加 `GET /api/auth/guide` 和 `POST /api/auth/guide`，仅从认证用户取身份和角色；返回 `step,skipped`，POST 接受 `start,skip` 幂等事件。`B/api/finance.py` 首次图片上传落库及 `submit_submission` 成功、`B/api/admin.py:review_submission` 通过或退回成功时在原事务单向推进，手机传图以所属财务为准。并发不得倒退或取消跳过；管理员不使用 uploaded。 | ✅ | 2026-12-25 |
| TASK-012 | 前置：TASK-011。REQ-003、REQ-004：更新 `F/api/{types,endpoints}.ts`，新增 `F/stores/guide.tsx` 的 `useGuide`，在 `F/App.tsx` 登录范围挂载。浏览器仅存 `worklog:guide:v1:<userId>:<role>:seen`；新账号优先完整教学，已见未完折叠，账号已有进度且设备未见仅轻提示一次，跳过优先。切换账号清内存并丢弃旧响应。缺存储不弹设备提示，网络失败不阻断。手动回看不改进度。 | ✅ | 2026-12-25 |
| TASK-013 | 前置：TASK-012。REQ-003：`F/pages/finance/FinanceWorkbenchPage.tsx` 复用真实文件选择、上传成功、提交事件刷新 `useGuide`。首页无待办时教学替代右栏，有待办时用整合的短引导而不遮盖队列；上传后只提示核对和提交，不替换操作。`F/components/admin/OnboardingCard.tsx:63–125` 按密码、正式资料、账号、配置并实测排序，保留 `B/api/system.py:onboarding_status` 真实条件、样例清理保护。非初始管理员提示联系初始管理员；准备就绪展示首次审核或等待说明。 | ✅ | 2026-12-25 |
| TASK-014 | 前置：TASK-013。REQ-004：把 `F/components/layout/QuickHelpDrawer.tsx` 的有效内容迁入新 `F/components/layout/UsageGuide.tsx`，按角色分组并提供回看入口；复用 `F/components/workbench/ShortcutHelp.tsx` 快捷键来源。`F/pages/finance/FinanceWorkbenchPage.tsx` 与 `F/pages/admin/AdminReviewPage.tsx` 对应上传、红字、下一处问题、缺价、重新打开旧表位置给一条上下文提示；首次提示按账号、角色、场景记忆，安全警告不隐藏。 | ✅ | 2026-12-25 |
| TASK-015 | 前置：无。REQ-007：`B/services/settings_service.py`、`B/api/admin_settings.py`、`B/schemas/schemas.py` 按现有配置版本、校验、审计和回滚约定增加 `backup_interval_days`（整数 1–365，默认 7）。`B/api/system.py` 新增管理员只读 `GET /api/system/backup-status`，复用 `_last_backup`，返回 `last_backup_at,days_since_last_backup,backup_interval_days,due`，无记录或间隔达到阈值才提醒。不得触发停服检测。 | ✅ | 2026-12-25 |
| TASK-016 | 前置：TASK-014、TASK-015。REQ-007：更新 `F/api/{types,endpoints}.ts` 和 `F/pages/admin/AdminSettingsPage.tsx`，新 `F/components/admin/BackupPanel.tsx` 共用备份时间、周期、数据库热备、结果及完整备份说明；`F/pages/admin/AdminSubmissionsPage.tsx` 到期才显示操作提醒，失败可重试。周期走设置保存，热备不能隐式保存其他修改，成功刷新并撤下提醒。 | ✅ | 2026-12-25 |
| TASK-017 | 前置：TASK-016。REQ-007、SEC-001：从 `F/components/layout/EndOfDayDrawer.tsx:25–101,151–180` 提取 `F/components/admin/ServiceMaintenance.tsx`，挂 `AdminSettingsPage.tsx` 服务维护。只在主动查看时取状态；等待或确认时每 3 秒复查，退出清理计时。展示同事、识别、保存，支持暂停和恢复，关闭不取消；远端不提供控制。确认前重取本机与安全状态，失败禁止执行。`B/api/system.py` 保持服务端权限、锁及最终复核，覆盖 TEST-005。 | ✅ | 2026-12-25 |
| TASK-018 | 前置：TASK-014。REQ-007：将 `OnboardingCard.tsx` 和旧收工名片复制归一到 `F/components/admin/AccessCard.tsx`；在上线准备、`F/pages/admin/AdminUsersPage.tsx` 建号成功处和常规账号页复用。局域网 HTTP 无剪贴板或拒绝时展示可选择文本，复制成功原位反馈。 | ✅ | 2026-12-25 |
| TASK-019 | 前置：TASK-017、TASK-018。REQ-002、REQ-004、REQ-007：`F/components/layout/AppShell.tsx` 切换使用指南并移除过渡入口、旧状态和导入，删除 `QuickHelpDrawer.tsx`、`EndOfDayDrawer.tsx`；维护横幅提供本机管理员返回维护的路径，仍走导航保护。更新所有引用旧按钮的提示与测试。按 TEST-004、TEST-005 核对入口迁移。 | ✅ | 2026-12-25 |

### Implementation Phase 3

- **GOAL-003**: 让异常可处理、保存状态可信、队列和导出可恢复。入口：GOAL-002；出口：TEST-003、TEST-006、TEST-007 通过且 CON-001 对照无差异。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-020 | 前置：无。REQ-004、REQ-008：在 `F/components/workbench/{PriceLibraryNotice,ValidationBar}.tsx`、`F/pages/finance/FinanceWorkbenchPage.tsx:2635–2790` 复用现有价库、校验与退回批注。按原因、影响、授权动作组织；只用现有可靠金额计算结果，缺价不估算。失败图提供旋转、重试、保留原图手录；退回仍按项确认；不改图表联动。 | ✅ | 2026-12-25 |
| TASK-021 | 前置：TASK-020。REQ-008：`F/pages/finance/FinanceWorkbenchPage.tsx:2389–2633`、`F/stores/{navigationGuard,auth}.tsx` 和 `F/api/client.ts` 复用版本与保存序号；冲突、未保存断网、失败、保存中、已保存分别显示，迟到响应不得清新修改。失败原地重试、冲突保留合并、401 原地重登；离开须等待保存或明确放弃。仅领域成功给短回执。 | ✅ | 2026-12-25 |
| TASK-022 | 前置：无。REQ-006、REQ-008、REQ-009：`F/pages/admin/{AdminReviewPage,AdminSubmissionsPage}.tsx`、`F/utils/reviewFilters.ts` 与 `B/api/admin.py:_pending_queue` 保持同一筛选、排序和游标。复用现有金额与风险区域解释签收、退回、撤销重开；完成后刷新队列，返回恢复分页和目标，已移出则说明去向。并发修改重载前保留意见，重新校验签收；禁止把旧决定应用到新版本。 | ✅ | 2026-12-25 |
| TASK-023 | 前置：TASK-021、TASK-022。REQ-005、REQ-009：`F/pages/finance/FinanceSubmissionsPage.tsx:296–533` 与管理员列表统一搜索、日期、清除、状态术语、归位和滚动恢复，退回原因与修改重提同处；`F/components/ui/EmptyState.tsx` 区分首次、已清空、筛选无匹配、无退回与读取失败。按路由历史保存滚动和目标，切账号不复用。 | ✅ | 2026-12-25 |
| TASK-024 | 前置：TASK-023。REQ-006、REQ-010：核对 `B/services/exporter.py`、`B/api/admin.py:754–857`、`B/api/finance.py:export_my_submission` 已有回执，单据数、去重人数、工资额取实际导出集合，复用现有下载元数据，缺失字段随同下载响应补齐。统一 `F/api/endpoints.ts` 及财务、管理员列表与详情下载成功回执，说明文件名、用途与重导替换；保留模拟及未审确认，失败/取消不报成功。成功刷新受影响计数与查询；不改工作簿。 | ✅ | 2026-12-25 |

### Implementation Phase 4

- **GOAL-004**: 完成其余页面、反馈与跨尺寸交付。入口：GOAL-003；出口：全部 TEST 项通过、说明与界面一致、证据归档后才可将计划标为 Completed。

| Task | Description | Completed | Date |
|------|-------------|-----------|------|
| TASK-025 | 前置：无。REQ-001、REQ-010：`F/pages/login/LoginPage.tsx` 保留大写锁定、冷却、错误恢复并统一品牌；`F/pages/admin/{AdminMasterDataPage,AdminUsersPage,AdminAuditLogsPage}.tsx` 套列表容器、分层筛选与排序，空库优先模板和导入，保留账号权限影响说明，日志按操作者、时间、对象、动作展示且不泄露脱敏字段。 | ✅ | 2026-12-25 |
| TASK-026 | 前置：无。REQ-007、REQ-010：`F/pages/admin/AdminSettingsPage.tsx:506–705` 以 form 容器分识别、业务规则、数据与备份、服务维护；桌面说明和输入按 4:8，窄屏顺排，密钥长字段不截断。主操作为保存，测试、来源、推演、版本冲突、重载、回滚仍可达，维护动作与配置提交分离。 | ✅ | 2026-12-25 |
| TASK-027 | 前置：无。REQ-005、REQ-009、REQ-010：`F/pages/mobile/MobileUploadPage.tsx` 与 `F/pages/finance/FinanceWorkbenchPage.tsx` 使用相同拍摄和格式提示。按文件呈现上传、识别、失败重试及成功回执；已成功项不重传，完成图片可先核对，过期提示回电脑重新生成。沿用令牌作用域和时限，不扩大手机端读权限或伪造百分比。 | ✅ | 2026-12-25 |
| TASK-028 | 前置：TASK-025、TASK-026、TASK-027。REQ-001、REQ-009、REQ-010：逐页应用 `F/components/ui/{EmptyState,Modal,Toast,Button}.tsx` 与 `F/index.css` 约定；首屏骨架，筛选保留同身份旧结果并冻结错误范围批量操作，统计独立重试；删除确认列对象与后果，非阻断成功不抢焦点。按 PRD 术语表统一 `F/api/client.ts` 和页面文案；一并更新 `UI_UX_DESIGN.md`、`USAGE.md` 的入口、备份范围、维护与角色路径。 | ✅ | 2026-12-25 |
| TASK-029 | 前置：TASK-028。按 TEST-001 至 TEST-008 收集对应实现版本的结果、视口截图、键盘记录和例外说明；复测受最终样式影响的主路径，对照 CON-001。测试未过不发布；修复后复查受影响路径。发布时前后端同版本，按 RISK-004 处理回退。 | ✅ | 2026-12-25 |

## 3. Alternatives

- **ALT-001**: 保留两个抽屉并换图标：仍需主动翻找且混合运维与业务，拒绝。
- **ALT-002**: 仅用 localStorage 记录教学：无法跨设备恢复，无法区分新账号与换机，拒绝。
- **ALT-003**: 在已通过列表当前页过滤待导出：分页、数量与批量导出会错位，拒绝。
- **ALT-004**: 全站全宽或增加首页图表：加重表单扫读负担，采用内容分栏和三档容器。

## 4. Dependencies

- **DEP-001**: 已有 Python 项目环境、SQLite 隔离测试库、FastAPI 生命周期与 `Base.metadata.create_all`。新表在既有模型登记，无破坏式列迁移。
- **DEP-002**: `frontend/package.json` 已安装依赖及支持 `--experimental-strip-types` 的 Node；复用内置测试运行器与 Vite 构建。
- **DEP-003**: 使用隔离部署、两种浏览器配置、财务 A/B、管理员、本机及局域网访问。测试数据使用模拟或脱敏样本；真实识别仅在已配置且授权的测试环境验收。不得对生产服务做停服演练。
- **DEP-004**: 阶段依赖 GOAL-001 → GOAL-002 → GOAL-003 → GOAL-004。阶段二切换前须具备业务汇总、指南、名片、备份、维护五个去向。共享文件按表内前置顺序合并。

## 5. Files

- **FILE-001**: `frontend/src/index.css`、`frontend/src/components/{ui,layout}/`、`frontend/src/App.tsx`：样式、页面壳层、菜单、反馈与指南。
- **FILE-002**: `frontend/src/pages/{finance,admin,login,mobile}/`、`frontend/src/components/{admin,workbench}/`：角色任务、教学、维护与异常处理；遵守 CON-001。
- **FILE-003**: `frontend/src/{stores,api,utils}/`：会话隔离、请求类型、筛选序列化、保存保护、回执。
- **FILE-004**: `backend/app/{main.py,models/models.py,schemas/schemas.py}`：启动登记、教学持久化与响应模型。
- **FILE-005**: `backend/app/api/{admin,finance,system,auth,admin_settings}.py`、`backend/app/services/{serializers,settings_service,exporter}.py`：统计授权、备份、引导事件与导出。
- **FILE-006**: `backend/tests/`、`frontend/tests/`、`USAGE.md`、`UI_UX_DESIGN.md`：可执行回归、使用入口、视觉规范。

## 6. Testing

后端命令从 `backend/` 执行，前端从仓库根执行。新增前端纯逻辑边界用例放 `frontend/tests/workspaceUx.test.ts`，不得以源码字符串代替用户行为。每阶段只跑有关文件；交付时汇总结果及最终变动影响的重测。浏览器使用独立测试账号和隔离库。

- **TEST-001**: REQ-001、REQ-002、REQ-009。`npm --prefix frontend run build`；真实浏览器 1024×768、1280×800、1366×768、1440×900、1920×1080、2560×1440 截取首页、列表、分屏与表单前后图。1366 首屏看见主动作和首条业务内容，无页面级横滚，列表内部横滚操作可达。Tab、Enter、Esc、200% 缩放、减少动画和忙碌关闭逐项验证。对照 CON-001 切换模式、选行、原图操作、焦点和分栏比例均不改变。
- **TEST-002**: REQ-005。`python -m pytest tests/test_finance_summary.py -q`；覆盖空库、仅历史、退回带摘要、草稿和等待并存、同时间排序、月界、他人记录隔离。浏览器实测拖入、粘贴、扫码入口、窄屏退回锚点、继续与返回。
- **TEST-003**: REQ-006。`python -m pytest tests/test_admin_review_flow.py tests/test_onboarding_and_eod.py tests/test_master_data_and_export.py -q`。固定业务日，构造 21 单首次待导出、1 单需重导、1 单已有效导出、未通过强制导出、跨日待审和草稿；断言待导出 22、需重导 1，分页并集、导出实际 ID 和计数一致。另测重开未通过、通过后重导归零、提交日与记账日不同、午夜边界、互斥筛选 422、过期响应与并发处理。`node --experimental-strip-types --test frontend/tests/workspaceUx.test.ts` 验证筛选 URL 往返及清除。
- **TEST-004**: REQ-003、REQ-004。`python -m pytest tests/test_models_and_seed.py tests/test_onboarding_and_eod.py tests/test_auth_hardening.py -q`。覆盖空库、旧库升级两次、账号切换、角色切回、跳过、并发进度、业务失败不推进、模拟不算实测。两浏览器分别验证首次完整、再次折叠、换机轻提示、跳过不重现、禁用存储、手动回看和无待审。新财务不打开指南完成首单；未经授权不能写他人状态。
- **TEST-005**: REQ-007、REQ-002。`python -m pytest tests/test_system_lifecycle.py tests/test_onboarding_and_eod.py tests/test_admin_settings_api.py tests/test_settings_rollback_version.py -q`。覆盖无记录、周期前一天、到期、1/365 合法与 0/366/小数拒绝、热备失败/成功、配置冲突、名片复制降级。验证远端拒绝、本机活跃用户/识别/写入各自阻断、暂停后关闭不恢复、手动恢复、确认前状态变化、查询失败禁止停服；退出不关服务。
- **TEST-006**: REQ-008、REQ-009。`python -m pytest tests/test_concurrency_and_safety.py tests/test_optimistic_lock_and_counters.py tests/test_finance_pipeline.py tests/test_admin_review_flow.py -q`。浏览器实测差价取舍、缺价、手录、退回签收、慢响应后继续编辑、断网重试、409 合并、401 重登、离开取消与放弃。未保存时不得显示已保存；审核意见、筛选、页码、滚动及最近已审可恢复。
- **TEST-007**: REQ-006、REQ-010。`python -m pytest tests/test_master_data_and_export.py tests/test_audit_and_metrics.py -q`。在现有角色权限下分别取单笔与批量 XLSX/CSV，用实际文件核对回执名、用途、单数、去重人数和金额；覆盖重复员工、模拟、非通过、取消、失败、重导与旧文件提醒，不能以全局统计代替导出结果。
- **TEST-008**: REQ-009、REQ-010。`python -m pytest tests/test_login_rate_limit.py tests/test_master_data_upgrade.py tests/test_system_lifecycle.py tests/test_admin_settings_api.py -q`；`node --experimental-strip-types --test frontend/tests/workspaceUx.test.ts` 与本次受影响的 `frontend/tests/batch*.test.ts`；`npm --prefix frontend run build`。实际浏览器走登录、空库导入、建号、分享、设置回滚、审计脱敏、筛选失败重试和 390×844 手机传图，验证过期、混合成功失败、重复点击、部分识别先完成；截取成功、空、失败三态。未实际运行的项标明未验收。

## 7. Risks & Assumptions

- **RISK-001**: 旧库误识别为首次使用。用启动前 `is_existing_db`、播种前迁移标记和角色主键隔离；不以浏览器缓存证明业务完成。
- **RISK-002**: 导出时间、重开标记与首次导出混淆。统一集合谓词，使用实际审核时间，审核未通过不得进入正式待导出集合；异常历史宁可提示复核，不把失效文件当有效。
- **RISK-003**: 全局样式或入口切换破坏现有工作流。分屏样式隔离，保留迁移前操作证据，按 TEST-001 对照，入口替代齐备再删除。
- **RISK-004**: 版本混用或部署失败。发布前保留当前前后端配套版本并完成含原图的完整备份；仅在隔离环境演练升级、重启和回退。回退优先恢复配套应用版本，保留新增表与业务写入，禁止用旧库覆盖新工单；验证旧版本可读偏好和设置，未通过不发布。
- **ASSUMPTION-001**: 「新设备」定义为新浏览器站点存储；清除站点数据等同换浏览器，不推断物理设备。完成与跳过以服务器为准。
- **ASSUMPTION-002**: 业务日按服务器当地日期；最近数据库备份不证明原图已备份；7 天是可调整的初始提醒周期，不是强制停服条件。

## 8. Related Specifications / Further Reading

- [本次 PRD 与范围裁决](../docs/superpowers/specs/2026-12-25-web-workspace-ux-prd.md)
- [现行设计规范](../UI_UX_DESIGN.md) · [用户指南](../USAGE.md)
- [已完成的上轮计划](./feature-ui-ux-100x-upgrade-1.md) · [上轮蓝图](../docs/superpowers/specs/2026-12-23-ui-ux-100x-blueprint.md)
