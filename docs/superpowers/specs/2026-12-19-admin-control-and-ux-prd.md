# Worklog OCR — Admin 管控能力、系统配置与全流程体验升级 PRD

- **文档版本**: v1.0
- **日期**: 2026-12-19
- **状态**: 待评审（Draft）
- **适用范围**: `worklog-ocr` Web 全栈（Backend FastAPI + SQLite / Frontend React 19 + TypeScript）
- **关联基线**: [四层混合手写工资单识别系统设计规格](./2026-12-19-four-layer-payroll-ocr-design.md)

---

## 1. 背景与产品目标

当前 `worklog-ocr` 已跑通四层混合手写工资单识别流水线（L1 预处理 → L2 VLM 转录 → L3 确定性仲裁与校验 → L4 HITL 工作台与 Excel 导出），但在**管理员可管控性、审核流转体验、财务-管理员闭环与运营治理**方面存在明显短板：

1. **配置黑盒化**：OCR API 地址/密钥/模型、超时重试、低置信度阈值、对账容差等均写死在 `.env` 或源码常量中，管理员无法在 Web 端查看、调整或测试连通性。
2. **审核流转割裂**：管理员审核通过/退回单据后，返回列表因默认仅筛「待复核」且未同步 URL，单据视觉上“凭空消失”，无法确认已处理结果，也无法撤销/重开或顺畅衔接下一待审。
3. **跨角色闭环不可追溯**：财务重提会清空上轮退回意见与复核人；无审核时间线、无操作审计日志、无并发乐观锁；财务无法导出本人已通过单据，而管理员导出又未限制草稿/退回态。
4. **工作台与主数据风险**：工作台路由切换丢未保存修改、上传期间编辑被覆盖、删除行无确认；主数据全量加载无分页、硬删除无保护、批量导入无预检且缺省列会静默覆盖停用状态；账号管理不支持编辑姓名/角色、无自助改密且改密不吊销旧 JWT。

### 核心目标
- **可配置**：将 OCR 引擎参数与核心校验阈值迁入 Admin Web「系统设置」页，实现加密存储、掩码展示、连通性测试、快照隔离与变更审计。
- **可追踪**：修复确认后“消失”体验，补齐审核历史时间线、复核回执、撤销重开与全链路操作审计。
- **防丢防错**：消除工作台未保存丢失与并发静默覆盖风险，加固主数据导入/删除保护与导出状态口径。
- **可运营**：补齐账号安全治理、OCR 任务超时自愈与 Admin 运营指标概览。

### 非目标（本期明确不做）
- 多级审批流 / 自定义审批节点编排。
- VLM 单元格级精确 bbox 裁图联动、模型在线微调。
- 提示词 `skills/*.md` 的自由文本在线编辑（因与 `schema.py` 强耦合，列为 P2 受控能力）。
- 多租户与外部 SSO/OAuth 集成。

---

## 2. 角色与核心场景

| 角色 | 核心诉求 |
|---|---|
| **管理员（Admin）** | ① 在 Web 端配置/切换 OCR API 与校验阈值并一键测通；② 审核单据后仍能清晰看到“已处理”状态与回执，支持连续复核下一单和误操作撤销；③ 安全维护主数据（分页、预检导入、软停用、导出）和账号（改姓名/角色、强安全策略）；④ 随时追溯审计日志与运营积压/OCR 健康度。 |
| **财务（Finance）** | ① 录入和修改时绝不静默丢数据，清晰看到 OCR 差异和低置信度；② 退回时能看到完整历史意见并快速定位问题；③ 识别超时/失败可一键重试；④ 能够导出本人「已通过」的工资单，无需反复找管理员代导。 |

---

## 3. 分阶段功能需求

### Phase 1（P0）：系统设置、审核流转修复与数据安全止损

#### 3.1 Admin「系统设置 / 引擎配置」模块
- **配置分层**：优先级 `代码默认值 < .env 环境变量 < DB app_setting（Admin 动态配置）`。
  - **纳入 Admin Web 动态配置**：
    - OCR 引擎组：`ocr.provider`（`mock` / `vision_api`，非法值报错而非静默回退）、`ocr.api_base_url`、`ocr.api_key`（密文存储）、`ocr.model`、`ocr.timeout_seconds`（5–300）、`ocr.structured_mode`（`auto` / `json_schema` / `json_object`）、`ocr.max_retries`（0–5）、`ocr.image_max_edge`（800–4096）、`ocr.default_unit`。
    - 校验与对账组：`validation.ocr_low_confidence_threshold`（0–1）、`validation.workload_high_warning_threshold`（>0，**同时补齐后端实际告警 flag 生成逻辑**）、`reconcile.max_reasonable_price`、`reconcile.price_tolerance`、`reconcile.qty_tolerance`、`preprocess.low_res_short_edge`、`reconcile.auto_verify_green`（绿灯自动核验开关）。
    - 上传与导出组：`upload.max_image_bytes`（错误提示文案动态联动）、`export.default_format`（`xlsx` / `csv`）。
  - **保留在环境变量（部署层，Admin 页只读提示或不暴露）**：`DATABASE_URL`、`UPLOAD_DIR`、`SECRET_KEY`、`APP_ENV`、`CORS_ORIGINS`（从硬编码改为环境变量）、`APP_CONFIG_ENC_KEY`（用于加密 DB 中敏感配置的主密钥，独立于 `SECRET_KEY`）。
- **敏感配置安全**：
  - `ocr.api_key` 使用独立主密钥经对称认证加密（Fernet / AES-GCM）落库。
  - GET 接口仅返回掩码（如 `sk-***abcd`）与来源标识（`db` / `env` / `default`）；保存时留空表示“保持原值”，需显式传 `clear=true` 才清空；审计日志绝不记录明文。
- **连通性测试（「测试连接」按钮）**：
  - 提供 `POST /api/admin/settings/ocr/test`，支持使用“已保存配置”或“表单未保存临时参数”发起最小化 `/chat/completions` 探测（超时 ≤ 10s），返回延迟、模型响应状态及 `json_schema` 支持情况，且不回传敏感请求头。
- **运行时一致性与快照隔离**：
  - 消除所有模块导入期的 `cfg: Settings = settings` 默认参数捕获，统一通过 `SettingsService`（带短 TTL 缓存与写时失效）读取。
  - `vision_api.py` 的 `_fallback_to_json_object` 缓存按 `(base_url, model, structured_mode)` 键控，并在配置变更时清空。
  - `run_image_ocr_pipeline` 启动时读取一次配置快照写入 `SubmissionImage.config_snapshot_json`，确保同批上传与单图流水线前后一致。
  - 已通过（`approved`）单据查看详情时展示持久化快照结果，不因阈值或主数据变更发生展示漂移。

#### 3.2 Admin 审核列表留存与连续复核流转
- **解决“确认后消失”问题**：
  - `AdminSubmissionsPage` 所有筛选条件（`status` / `uploader_id` / `date_from` / `date_to` / `keyword` / `page` / `sort`）同步至 URL `useSearchParams`。
  - 列表顶部改为四态 Tab：**全部 / 待复核 / 已通过 / 已退回**，每个 Tab 展示后端实时计数（由列表接口直接返回 `status_counts`）；**默认 Tab 设为「全部」**（或允许用户切换并由 URL 记住），确认通过/退回后单据保留在列表中，状态徽标即时更新为「已通过 / 已退回」。
  - 列表新增展示列：**复核人**（`reviewer_name`）、**复核时间**（`reviewed_at`）、**复核意见摘要**（`review_comment` tooltip），并渲染后端已返回的 `low_confidence_count`。
  - 若用户在「待复核」Tab 进入审核并返回，显示顶部轻量回执条：「单据 `SUB-...` 已通过/已退回，已移至对应状态 · 查看」。
- **连续复核与撤销重开**：
  - `AdminReviewPage` 复核成功后，主操作区切换为结果回执条 + **「继续复核下一待审（剩余 N 单）」** + **「返回列表（保留原筛选）」**。
  - 顶部增加「上一单 / 下一单」导航，并在 `:id` 路由参数变化时完整重置 `activeIssueIndex / focusTarget / adminFilter / 弹窗` 等局部状态。
  - 新增**撤销复核 / 重新打开**接口 `POST /api/admin/submissions/{id}/reopen`：允许管理员将 `approved` 或 `rejected` 单据退回 `pending_review`（必填原因 + 二次确认；若曾导出则强警告），完整写入历史与审计日志。

#### 3.3 审核历史时间线与全链路数据安全止损
- **审核历史表 `submission_review_events`**：
  - 记录每一次 `submit / approve / reject / reopen` 事件（`submission_id`, `action`, `from_status`, `to_status`, `actor_id`, `comment`, `created_at`）。
  - 财务重提（`submit_submission`）不再销毁历史退回意见（保留事件表全量记录，详情页展示完整审核时间线）。
- **并发乐观锁与原子单号**：
  - `Submission` 增加 `version` 整数列；财务 `PUT /submissions/{id}` 与管理员 `review / reopen` 携带期望 `version`，冲突返回 `409 Conflict`，前端保留本地编辑并提示刷新。
  - `_generate_submission_no` 改为事务内原子计数器表 `submission_counters(date_key, seq)`，消除并发建单 `UNIQUE` 冲突。
- **工作台防丢数据**：
  - `FinanceWorkbenchPage` 在路由/提交单切换前先 `await flushSave()`，不再静默丢弃防抖中的未保存修改。
  - 上传图片期间禁用表格写入或在响应合并时保留本地 dirty 字段，防止上传返回覆写编辑内容。
  - 删除记录行与删除失败图片统一增加确认弹窗（与删除原图一致）。
- **导出权限与状态口径修正**：
  - 管理员导出默认仅导出 `approved` 单据；若筛选包含 `draft / pending_review / rejected`，前端显著警告并需显式传 `include_non_approved=true` 才允许导出；导出失败透传后端 `detail`。
  - 开放财务端导出接口 `GET /api/finance/submissions/{id}/export`（仅限本人且 `status == "approved"` 的单据）。
- **基础认证安全加固**：
  - 非 `development` 环境若 `SECRET_KEY` 为默认值或空，启动即拒绝。
  - `seed.py` 仅在数据库无任何用户或显式开启 `SEED_DEMO=1` 时创建演示账号，避免误删后静默复活默认口令。
  - 新增 `POST /api/auth/change-password`（用户自助改密）；`User` 新增 `token_version` 字段，改密、管理员重置密码或停用账号时递增 `token_version`，`get_current_user` 校验一致，使旧 JWT 立即失效。

---

### Phase 2（P1）：审计治理、主数据/账号升级与工作台效率

#### 3.4 操作审计日志与运营概览
- **通用审计日志表 `audit_logs`**：
  - 记录 `actor_id`, `action`, `resource_type`, `resource_id`, `summary`, `diff_json`（脱敏）, `ip_address`, `created_at`。
  - 覆盖范围：登录/改密、系统设置变更、主数据增删改/导入、审批/退回/重开、工资表导出、账号管理。
  - 新增 Admin「操作日志」页（支持按操作类型、操作人、资源类型、时间区间筛选与分页）。
- **运营指标概览**：
  - 新增 `ocr_calls` 记录表（`image_id`, `provider`, `model`, `prompt_version`, `latency_ms`, `status`, `error_code`, `prompt_tokens`, `completion_tokens`, `retry_count`）。
  - 新增 `GET /api/admin/metrics/overview?range=7d|30d`，展示：待复核积压数与最老等待时长、OCR 失败/处理中图片数、OCR 成功率与平均耗时、平均复核时长、低置信度率、人工修正率、退回率；在 Admin 审核总览顶部以可折叠概览卡呈现。

#### 3.5 主数据与账号管理升级
- **主数据管理（员工 / 工价 / 规格词表）**：
  - 三表查询接口统一支持分页（`page`, `page_size`）、排序、`is_active` 状态筛选。
  - 删除默认改为**软停用**（仅对未被任何历史记录引用的条目开放物理删除且需二次确认）。
  - 批量导入支持 `?dry_run=true` 预检，返回新增/更新/跳过/错误行明细；修正空列覆盖语义（缺省 `is_active` / `workshop` / `category` 列更新时保持原值，不覆盖为默认值）。
  - 新增三表数据导出接口（`.xlsx` / `.csv`）；为 `SpecVocabulary(vocab_type, raw_pattern)` 补齐 DB 唯一约束与正则合法性校验。
- **账号管理**：
  - `UserUpdate` 支持修改 `display_name` 与 `role`；新建账号支持选择角色（选 `admin` 时二次确认）。
  - 后端强制保护“至少保留一个启用中的 `admin`”，禁止自我停用或自我降级。
  - `User` 新增 `last_login_at`；重置密码弹窗增加二次确认输入框。

#### 3.6 工作台与 OCR 健壮性提升
- **OCR 任务超时自愈与重试**：
  - 启动时将遗留 `pending / processing` 图片标记为超时失败；前端轮询增加超时上限与可见性暂停，超时后直接显示「识别超时，点击重新识别」。
  - 失败面板内置「重新识别」按钮；允许 Admin 在审核页触发单图重新识别。
- **共享工作台体验增强**：
  - `RecordTable` 编辑态同步展示“与 OCR 原值不同”紫色高亮及悬停原值；`DailyCellsDrawer` 与行内依据后端下发的 `ocr_low_confidence_threshold` 展示低置信度视觉角标。
  - 增加本地撤销/重做栈（`Ctrl/Cmd+Z`）与 `ImageViewer` 快捷键（`+/-` 缩放、`R` 旋转、`0` 复位含旋转、`←/→` 切图）及光标锚定缩放。
  - 新增缩略图变体接口 `GET /api/files/images/{id}?variant=thumb`，避免列表全量加载大图常驻内存。
  - 退回意见支持关联到具体图片/记录行（结构化 `annotations`），财务端点击可直接定位到对应行。
  - Finance「我的提交」列表新增关键字搜索、记账日期范围筛选、OCR 失败/识别中状态徽标；详情页与列表页增加窗口聚焦刷新与待复核状态轻量轮询。

---

### Phase 3（P2）：规模化、运维工具与文档对齐

- **批量操作与异步导出**：Admin 审核列表支持多选批量通过/退回（逐条返回结果与部分失败明细）；大数据量导出异步化与导出条数/金额二次确认。
- **运维维护**：新增草稿删除/归档接口、SQLite 在线备份脚本与孤儿上传文件清理脚本；增强 `/api/health` 检查 DB/存储可写性；引入 Alembic 数据库迁移。
- **提示词版本治理与文档同步**：`skills/*.md` 只读版本预览与受控灰度；回写 `DESIGN.md` 与 `UI_UX_DESIGN.md` 对齐四层流水线现状。

---

## 4. 关键数据模型增量概览

| 表名 | 阶段 | 核心用途 |
|---|---|---|
| `app_settings` | P0 | 动态系统配置（`key`, `value_json`, `is_secret`, `encrypted_value`, `version`, `updated_by`, `updated_at`） |
| `submission_review_events` | P0 | 审核流转历史时间线（`submission_id`, `action`, `from_status`, `to_status`, `actor_id`, `comment`, `annotations_json`, `created_at`） |
| `submission_counters` | P0 | 按日期原子递增单号计数器（`date_key`, `seq`） |
| `audit_logs` | P1 | 全系统操作审计日志（`actor_id`, `action`, `resource_type`, `resource_id`, `summary`, `diff_json`, `ip_address`, `created_at`） |
| `ocr_calls` | P1 | OCR 调用耗时、状态、重试与 Token 统计 |
| 既有表增量列 | P0/P1 | `submissions.version`、`submission_images.config_snapshot_json`、`users.token_version`、`users.last_login_at`、`spec_vocabulary` 复合唯一约束 |

---

## 5. 验收标准（关键场景）

1. **动态配置生效与安全**：Admin 在 Web 修改 `OCR_MODEL` 与 `OCR_LOW_CONFIDENCE_THRESHOLD` 后，无需重启服务，新上传图片立即使用新配置并记录配置快照；API Key 刷新页面仅显示掩码，留空保存不覆盖原 Key；「测试连接」在 10 秒内返回明确结果；修改阈值后，历史已 `approved` 单据打开查看时 flag 不发生漂移。
2. **审核留存与流转**：Admin 在审核列表默认「全部」Tab 进入某待审单点击通过后，返回列表该单仍可见且显示「已通过 + 复核人 + 时间」；审核页提供「下一待审」可连续处理且状态不串单；点击「撤销复核」填原因后单据恢复 `pending_review` 且时间线可查。
3. **数据不丢失与并发保护**：财务编辑字段后未等 1.5s 防抖直接切走路由，重新打开修改已落盘；两个标签页同时编辑同一单据，后提交方收到明确 409 冲突提示而非静默覆盖；财务重提退回单后，历史退回意见仍完整保留在时间线中。
4. **权限与安全**：管理员重置某用户密码或用户自助改密后，旧 Token 立即返回 401；财务可导出本人已通过的 `.xlsx`，无法导出草稿或他人单据；非开发环境下默认 `SECRET_KEY` 启动报错退出。
